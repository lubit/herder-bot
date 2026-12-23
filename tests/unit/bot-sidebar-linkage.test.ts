import * as bunTest from "bun:test";
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type SharedStore = Map<string, unknown>;

const bunMock = (bunTest as unknown as {
  mock: { module(specifier: string, factory: () => Record<string, unknown>): void };
}).mock;

const sharedStore: SharedStore = new Map();
const localStore: Map<string, string> = new Map();
let isChecking = false;
let currentProps: Record<string, unknown> = {};
let currentLayout: Record<string, unknown> | null = null;
let currentSpaces: Array<Record<string, unknown>> = [];
let currentPanes: Array<Record<string, unknown>> = [];
let currentAgents: Array<Record<string, unknown>> = [];
let currentTerminals: Array<Record<string, unknown>> = [];
let currentFocused: Record<string, unknown> | null = null;
let currentMachines: Array<Record<string, unknown>> = [];
const runCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
const agentOrderCalls: string[][] = [];
const hcCalls: Array<string[]> = [];

if (!("localStorage" in globalThis)) {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => localStore.get(key) ?? null,
      setItem: (key: string, val: string) => { localStore.set(key, String(val)); },
      removeItem: (key: string) => { localStore.delete(key); },
      clear: () => { localStore.clear(); },
    },
    configurable: true,
  });
}

bunMock.module("herdr", () => ({
  agents: () => currentAgents,
  checking: () => isChecking,
  closeOverlay: () => null,
  exec: async () => ({ code: 1, stdout: "", stderr: "not a git repository" }),
  focused: () => currentFocused,
  hc: async (args: string[]) => {
    hcCalls.push(args);
    return { code: 0, stdout: '{"machines":[]}', stderr: "" };
  },
  home: () => "/Users/test",
  keys: () => [],
  layout: () => currentLayout,
  layoutOptions: () => ({}),
  machines: () => currentMachines,
  nextCommand: () => new Promise(() => {}),
  openOverlay: () => "ov-1",
  panes: () => currentPanes,
  props: () => currentProps,
  readTextFile: async () => null,
  run: (cmd: string, args?: Record<string, unknown>) => {
    runCalls.push({ cmd, args });
    return null;
  },
  setAgentOrder: (addrs: string[]) => {
    agentOrderCalls.push([...addrs]);
    return null;
  },
  settings: () => ({}),
  shared: (key: string) => sharedStore.get(key),
  setShared: (key: string, value: unknown) => {
    sharedStore.set(key, value);
    return null;
  },
  spaces: () => currentSpaces,
  terminals: () => currentTerminals,
  theme: () => ({
    foreground: "#ffffff",
    muted: "#999999",
    dim: "#666666",
    chrome: "#111111",
    surface: "#181818",
    canvas: "#202020",
    hover: "#222222",
    selected: "#333333",
    raised: "#282828",
    border: "#444444",
    input: "#555555",
    accent: "#4da3ff",
    blocked: "#ff5555",
    working: "#f5a623",
    done: "#4cd964",
    idle: "#888888",
    unknown: "#777777",
    solid: "#4da3ff",
    solid_foreground: "#000000",
    ansi2: "#4cd964",
    ansi6: "#5ac8fa",
  }),
  updates: () => ({ app: {}, mode: "manual" }),
  watchFolder: () => new Promise(() => {}),
  window: () => ({ visible: true, active: true, platform: "macos", titlebar: "none", buttons: false, fullscreen: false }),
}));

interface FakeNode {
  id?: string;
  tooltip?: string;
  kids: Array<FakeNode | string>;
  texts: string[];
  borderColor?: string;
  bg?: string;
  onClick?: (ev: unknown, cx: FakeCx) => void;
  onHover?: (over: boolean, cx: FakeCx) => void;
  onMouseDownLeft?: (ev: unknown, cx: FakeCx) => void;
  onMouseUpLeft?: (ev: unknown, cx: FakeCx) => void;
}

interface FakeCx {
  focus_handle(): { focus(): void; release(): void };
  notify(): void;
  stop_propagation(): void;
  sleep(): Promise<void>;
  spawn(body: (taskCx: FakeCx) => unknown): void;
  timer: {
    after(ms: number, handler: (taskCx: FakeCx) => void): void;
    every(ms: number, handler: (taskCx: FakeCx) => void): void;
  };
}

function makeFakeCx(): FakeCx {
  return {
    focus_handle: () => ({ focus: () => {}, release: () => {} }),
    notify: () => {},
    stop_propagation: () => {},
    sleep: async () => {},
    spawn: () => {},
    timer: {
      after: () => {},
      every: () => {},
    },
  };
}

function makeNode(tag = "div"): Record<string, unknown> {
  const node: FakeNode = { kids: [], texts: [] };
  void tag;
  const proxy: Record<string, unknown> = new Proxy(node as unknown as Record<string, unknown>, {
    get(target, prop: string) {
      if (prop === "__node") return node;
      if (prop === "id") return (val: string) => { node.id = val; return proxy; };
      if (prop === "tooltip") return (val: string) => { node.tooltip = val; return proxy; };
      if (prop === "border_color") return (val: string) => { node.borderColor = val; return proxy; };
      if (prop === "bg") return (val: string) => { node.bg = val; return proxy; };
      if (prop === "child") return (child: unknown) => {
        if (child !== null && child !== undefined && child !== false) {
          if (typeof child === "string" || typeof child === "number") {
            node.texts.push(String(child));
            node.kids.push(String(child));
          } else {
            const unwrapped = (child as { __node?: FakeNode }).__node ?? (child as FakeNode);
            node.kids.push(unwrapped);
          }
        }
        return proxy;
      };
      if (prop === "children") return (items: unknown[]) => {
        for (const item of items ?? []) {
          if (item !== null && item !== undefined && item !== false) {
            if (typeof item === "string" || typeof item === "number") {
              node.texts.push(String(item));
              node.kids.push(String(item));
            } else {
              const unwrapped = (item as { __node?: FakeNode }).__node ?? (item as FakeNode);
              node.kids.push(unwrapped);
            }
          }
        }
        return proxy;
      };
      if (prop === "when") return (cond: unknown, fn: (el: unknown) => unknown) => (cond ? fn(proxy) : proxy);
      if (prop === "on_click") return (fn: (ev: unknown, cx: FakeCx) => void) => { node.onClick = fn; return proxy; };
      if (prop === "on_hover") return (fn: (over: boolean, cx: FakeCx) => void) => { node.onHover = fn; return proxy; };
      if (prop === "on_mouse_down") return (btn: string, fn: (ev: unknown, cx: FakeCx) => void) => {
        if (btn === "left") node.onMouseDownLeft = fn;
        return proxy;
      };
      if (prop === "on_mouse_up") return (btn: string, fn: (ev: unknown, cx: FakeCx) => void) => {
        if (btn === "left") node.onMouseUpLeft = fn;
        return proxy;
      };
      if (prop in target) return target[prop];
      return () => proxy;
    },
  });
  return proxy;
}

function findById(root: unknown, targetId: string): FakeNode | null {
  if (!root || typeof root === "string") return null;
  const node = (root as { __node?: FakeNode }).__node ?? (root as FakeNode);
  if (node.id === targetId) return node;
  for (const child of node.kids ?? []) {
    const hit = findById(child, targetId);
    if (hit) return hit;
  }
  return null;
}

function collectIds(root: unknown, out: string[] = []): string[] {
  if (!root || typeof root === "string") return out;
  const node = (root as { __node?: FakeNode }).__node ?? (root as FakeNode);
  if (node.id) out.push(node.id);
  for (const child of node.kids ?? []) collectIds(child, out);
  return out;
}

function collectTexts(root: unknown, out: string[] = []): string[] {
  if (!root) return out;
  if (typeof root === "string") { out.push(root); return out; }
  const node = (root as { __node?: FakeNode }).__node ?? (root as FakeNode);
  for (const child of node.kids ?? []) collectTexts(child, out);
  return out;
}

bunMock.module("gpui-kit", () => ({
  div: () => makeNode("div"),
  image: () => makeNode("image"),
  svg: () => makeNode("svg"),
  View: class {},
}));

bunMock.module("gpui-base", () => ({
  v_flex: () => makeNode("v_flex"),
  h_flex: () => makeNode("h_flex"),
  Button: { new: (id: string) => (makeNode("button").id as (s: string) => unknown)(id) },
  ScrollHandle: { new: () => ({ scroll_to_item: () => {}, release: () => {} }) },
}));

const sheetSideDir = join(homedir(), ".config", "herdr-app", "mods", "bot-sheet-side");
const botChatDir = join(homedir(), ".config", "herdr-app", "mods", "bot-chat");
const hasMods = existsSync(join(sheetSideDir, "bot-workers.js"))
  && existsSync(join(sheetSideDir, "agents.js"))
  && existsSync(join(sheetSideDir, "spaces.js"))
  && existsSync(join(sheetSideDir, "main.js"))
  && existsSync(join(botChatDir, "workspace-state.js"))
  && existsSync(join(botChatDir, "bot-tabs.js"))
  && existsSync(join(botChatDir, "sidebar-tree.js"))
  && existsSync(join(botChatDir, "cards.js"));

if (!hasMods) {
  (describe as unknown as { skip(name: string, fn: () => void): void }).skip(
    "bot sidebar linkage",
    () => {
      it("requires bot-sheet-side and bot-chat mods", () => {});
    },
  );
} else {
  const botWorkers = await import(join(sheetSideDir, "bot-workers.js"));
  const agentsMod = await import(join(sheetSideDir, "agents.js"));
  const spacesMod = await import(join(sheetSideDir, "spaces.js"));
  const sheetMainMod = await import(join(sheetSideDir, "main.js"));
  const wsStateMod = await import(join(botChatDir, "workspace-state.js"));
  const botTabsMod = await import(join(botChatDir, "bot-tabs.js"));
  const sidebarTreeMod = await import(join(botChatDir, "sidebar-tree.js"));
  const cardsMod = await import(join(botChatDir, "cards.js"));

  registerTests({
    botWorkers,
    AgentList: agentsMod.AgentList,
    unifiedAgentsList: agentsMod.unifiedAgentsList,
    SpaceList: spacesMod.SpaceList,
    SheetSide: sheetMainMod.default,
    wsStateMod,
    botTabsMod,
    sidebarTreeMod,
    cardsMod,
  });
}

function registerTests(mods: Record<string, any>): void {
  const { botWorkers, AgentList, unifiedAgentsList, SpaceList, SheetSide, wsStateMod, botTabsMod, sidebarTreeMod, cardsMod } = mods;

  const theme = {
    foreground: "#fff",
    muted: "#999",
    dim: "#666",
    chrome: "#111",
    surface: "#181818",
    canvas: "#202020",
    hover: "#222",
    selected: "#333",
    raised: "#282828",
    border: "#444",
    input: "#555",
    accent: "#4da3ff",
    blocked: "#ff5555",
    working: "#f5a623",
    done: "#4cd964",
    idle: "#888",
    unknown: "#777",
    solid: "#4da3ff",
    solid_foreground: "#000",
    ansi2: "#4cd964",
    ansi6: "#5ac8fa",
  };

  beforeEach(() => {
    const g = globalThis as Record<string, any>;
    g.__herdrTestMod = {
      agents: () => currentAgents,
      checking: () => isChecking,
      closeOverlay: () => null,
      exec: async () => ({ code: 1, stdout: "", stderr: "not a git repository" }),
      focused: () => currentFocused,
      hc: async (args: string[]) => {
        hcCalls.push(args);
        return { code: 0, stdout: '{"machines":[]}', stderr: "" };
      },
      home: () => "/Users/test",
      keys: () => [],
      layout: () => currentLayout,
      layoutOptions: () => ({}),
      machines: () => currentMachines,
      nextCommand: () => new Promise(() => {}),
      openOverlay: () => "ov-1",
      panes: () => currentPanes,
      props: () => currentProps,
      readTextFile: async () => null,
      run: (cmd: string, args?: Record<string, unknown>) => {
        runCalls.push({ cmd, args });
        return null;
      },
      setAgentOrder: (addrs: string[]) => {
        agentOrderCalls.push([...addrs]);
        return null;
      },
      settings: () => ({}),
      shared: (key: string) => sharedStore.get(key),
      setShared: (key: string, value: unknown) => {
        sharedStore.set(key, value);
        return null;
      },
      spaces: () => currentSpaces,
      terminals: () => currentTerminals,
      theme: () => theme,
      updates: () => ({ app: {}, mode: "manual" }),
      watchFolder: () => new Promise(() => {}),
      window: () => ({ visible: true, active: true, platform: "macos", titlebar: "none", buttons: false, fullscreen: false }),
    };
    g.__gpuiTestKit = { div: () => makeNode("div"), image: () => makeNode("image"), svg: () => makeNode("svg") };
    g.__gpuiTestBase = {
      v_flex: () => makeNode("v_flex"),
      h_flex: () => makeNode("h_flex"),
      Button: { new: (id: string) => (makeNode("button").id as (s: string) => unknown)(id) },
      ScrollHandle: { new: () => ({ scroll_to_item: () => {}, release: () => {} }) },
    };
    sharedStore.clear();
    localStore.clear();
    isChecking = false;
    currentProps = {};
    currentLayout = {
      id: "root",
      children: [
        { id: "sidebar", size: { px: 268 } },
        { id: "work-top", active: "tabs", children: [] },
        { id: "main-stack", active: "main", children: [] },
      ],
    };
    currentSpaces = [];
    currentPanes = [];
    currentAgents = [];
    currentTerminals = [];
    currentFocused = null;
    currentMachines = [];
    runCalls.length = 0;
    agentOrderCalls.length = 0;
    hcCalls.length = 0;
  });

  afterAll(() => {
    const g = globalThis as Record<string, any>;
    g.__herdrTestMod = undefined;
    g.__gpuiTestKit = undefined;
    g.__gpuiTestBase = undefined;
  });

  describe("4-tier Worker -> Space matching (parity between bot-sheet-side and bot-chat)", () => {
    const spacesList = [
      { id: "sp-main", name: "herdr-bot", folder: "/repos/herdr-bot", machine: null, tabs: [{ id: "tab-1" }] },
      { id: "sp-wt", name: "交互优化", folder: "/wt/herdr-bot/feat", machine: null, tabs: [{ id: "tab-2" }] },
      { id: "sp-remote", name: "herdr-bot", folder: "/repos/herdr-bot", machine: "vps", tabs: [{ id: "tab-r" }] },
      { id: "sp-api", name: "api", folder: "/repos/api", machine: null, tabs: [{ id: "tab-3" }] },
      { id: "sp-dup-a", name: "dup", folder: "/a/service", machine: null, tabs: [{ id: "tab-4" }] },
      { id: "sp-dup-b", name: "dup", folder: "/b/service", machine: null, tabs: [{ id: "tab-5" }] },
    ];
    const spaceGitIndex = {
      "sp-main": { repo: "/repos/herdr-bot/.git", cwd: "/repos/herdr-bot", name: "herdr-bot", linked: false, machine: null },
      "sp-wt": { repo: "/repos/herdr-bot/.git", cwd: "/wt/herdr-bot/feat", name: "herdr-bot", linked: true, machine: null },
      "sp-api": { repo: "/repos/api/.git", cwd: "/repos/api", name: "api", linked: false, machine: null },
      "sp-dup-a": { repo: "/a/service/.git", cwd: "/a/service", name: "service", linked: false, machine: null },
      "sp-dup-b": { repo: "/b/service/.git", cwd: "/b/service", name: "service", linked: false, machine: null },
    };

    for (const [label, fn] of [
      ["bot-sheet-side/bot-workers.js", botWorkers.matchWorkerToSpace],
      ["bot-chat/workspace-state.js", wsStateMod.matchWorkerToSpace],
    ] as const) {
      it(`${label}: enforces strict priority label > pane > git_common > repo_path > unambiguous repo_name`, () => {
        // Tier 1: herdr.bot_space beats pane and git_common
        const t1 = fn({
          term: { address: "t1", labels: { "herdr.bot_space": "sp-api", "herdr.bot_git_common": "/repos/herdr-bot/.git" } },
          spacesList,
          panesList: [{ pane: "p1", tab: "tab-2", terminal: "t1" }],
          spaceGitIndex,
        });
        expect(t1?.spaceId).toBe("sp-api");
        expect(t1?.matchKind).toBe("label");

        // Tier 1 ignores missing/remote Space and falls through to Tier 2 (pane)
        const t2 = fn({
          term: { address: "t2", labels: { "herdr.bot_space": "sp-remote", "herdr.bot_git_common": "/repos/api/.git" } },
          spacesList,
          panesList: [{ pane: "p2", tab: "tab-2", terminal: "t2" }],
          spaceGitIndex,
        });
        expect(t2?.spaceId).toBe("sp-wt");
        expect(t2?.matchKind).toBe("pane");

        // Tier 3: git_common prefers exact cwd, otherwise non-linked main checkout
        const t3Exact = fn({
          term: { address: "t3", labels: { "herdr.bot_git_common": "/repos/herdr-bot/.git", "herdr.bot_repo": "/wt/herdr-bot/feat/" } },
          spacesList,
          panesList: [],
          spaceGitIndex,
        });
        expect(t3Exact?.spaceId).toBe("sp-wt");
        expect(t3Exact?.matchKind).toBe("git_common");

        const t3Main = fn({
          term: { address: "t4", labels: { "herdr.bot_git_common": "/repos/herdr-bot/.git", "herdr.bot_repo": "/other/wt" } },
          spacesList,
          panesList: [],
          spaceGitIndex,
        });
        expect(t3Main?.spaceId).toBe("sp-main");
        expect(t3Main?.matchKind).toBe("git_common");

        // Tier 4a: exact repo_path strips trailing slashes
        const t4Path = fn({
          term: { address: "t5", labels: { "herdr.bot_repo": "/repos/api///" } },
          spacesList,
          panesList: [],
          spaceGitIndex: {},
        });
        expect(t4Path?.spaceId).toBe("sp-api");
        expect(t4Path?.matchKind).toBe("repo_path");

        // Tier 4b: unambiguous repo name matches, ambiguous repo name returns null
        const t4Name = fn({
          term: { address: "t6", labels: { "herdr.bot_repo": "/tmp/clone/api" } },
          spacesList,
          panesList: [],
          spaceGitIndex,
        });
        expect(t4Name?.spaceId).toBe("sp-api");
        expect(t4Name?.matchKind).toBe("repo_name");

        const t4Amb = fn({
          term: { address: "t7", labels: { "herdr.bot_repo": "/tmp/clone/service" } },
          spacesList,
          panesList: [],
          spaceGitIndex,
        });
        expect(t4Amb).toBeNull();
      });
    }
  });

  describe("bot-sheet-side/agents.js merge, dedup, sort, group, rail, empty-state, Keep", () => {
    it("merges live Bot Workers, dedups kept Workers, ignores bot_chat, sorts/groups, and filters setAgentOrder to hasPane", () => {
      currentSpaces = [
        { id: "sp-main", name: "herdr-bot", folder: "/repos/herdr-bot", machine: null, active: true, tabs: [{ id: "tab-1", name: "dev", named: true }] },
      ];
      sharedStore.set("space.git_index", {
        "sp-main": { repo: "/repos/herdr-bot/.git", cwd: "/repos/herdr-bot", name: "herdr-bot", linked: false, machine: null },
      });
      sharedStore.set("bot.workers_index", {
        t20: { work_id: "w-20", bot_id: "main", agent: "codex", title: "Fix auth", repo_path: "/repos/herdr-bot", branch: "bot/r20", status: "working", needs_you: true, human_kept: false },
      });
      currentPanes = [
        { pane: "p1", tab: "tab-1", terminal: "t1", cwd: "/repos/herdr-bot" },
        { pane: "p2", tab: "tab-1", terminal: "t2", cwd: "/repos/herdr-bot" },
      ];
      currentAgents = [
        {
          address: "t1", pane: "p1", space: "sp-main", space_name: "herdr-bot", tab: "tab-1", tab_index: 0, tab_name: "dev",
          status: "idle", since: 100, app: "claude", program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: true, agent: true },
          title: "native", pane_name: null, seq: 1, pinned: false, focused: false,
        },
        {
          address: "t2", pane: "p2", space: "sp-main", space_name: "herdr-bot", tab: "tab-1", tab_index: 1, tab_name: "kept",
          status: "working", since: 200, app: "codex", program: { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: true, agent: true },
          title: "kept worker", pane_name: null, seq: 2, pinned: false, focused: false,
        },
      ];
      currentTerminals = [
        // Kept worker (already in agents() -> MUST dedup)
        {
          address: "t2", state: "live", status: "working",
          labels: { "herdr.bot": "main", "herdr.bot_work": "w-2", "herdr.bot_agent": "codex", "herdr.bot_repo": "/repos/herdr-bot", "herdr.bot_isolation": "host" },
        },
        // Pane-less matched worker with needs_you from board -> status upgrades to blocked
        {
          address: "t20", state: "live", status: "working", name: "bot-20",
          labels: { "herdr.bot": "main", "herdr.bot_work": "w-20", "herdr.bot_agent": "codex", "herdr.bot_git_common": "/repos/herdr-bot/.git", "herdr.bot_isolation": "host" },
        },
        // Pane-less unmatched non-main sandbox worker
        {
          address: "t30", state: "live", status: "error", name: "bot-30",
          labels: { "herdr.bot": "ops", "herdr.bot_work": "w-30", "herdr.bot_agent": "agy", "herdr.bot_repo": "/other/repo", "herdr.bot_isolation": "sandbox" },
        },
        // Bot chat terminal -> MUST be excluded
        {
          address: "t40", state: "live", status: "working",
          labels: { "herdr.bot": "main", "herdr.bot_chat": "default" },
        },
      ];

      const merged = unifiedAgentsList();
      expect(merged.map((a: any) => a.address)).toEqual(["t1", "t2", "t20", "t30"]);
      const kept = merged.find((a: any) => a.address === "t2");
      expect(kept.isBotWorker).toBe(true);
      expect(kept.hasPane).toBe(true);
      const t20 = merged.find((a: any) => a.address === "t20");
      expect(t20.status).toBe("blocked");
      expect(t20.space).toBe("sp-main");
      expect(t20.hasPane).toBe(false);
      const t30 = merged.find((a: any) => a.address === "t30");
      expect(t30.status).toBe("blocked");
      expect(t30.space).toBe("bot-unscoped");
      expect(t30.space_name).toBe("Bot Workers");

      // Priority mode: setAgentOrder only receives hasPane addresses (t1, t2)
      const list = new AgentList(makeFakeCx(), false);
      const prioRows = list.rows(theme, false);
      expect(agentOrderCalls.at(-1)?.slice().sort()).toEqual(["t1", "t2"]);
      expect(prioRows.flatMap((r: unknown) => collectIds(r))).toContain("agent-section-status-blocked");

      // Click pane-less worker in Bot mode -> peeks WITHOUT switching to space mode
      currentLayout = {
        id: "root",
        children: [
          { id: "work-top", active: "bot-tabs", children: [] },
          { id: "main-stack", active: "bot-term", children: [] },
        ],
      };
      sharedStore.set("bot.workspace", { mode: "bot", activeChatId: "default", openChats: [{ chatId: "default", title: "Home Chat" }] });
      const row20 = prioRows.map((r: unknown) => findById(r, "agent-t20")).find(Boolean);
      expect(row20).toBeTruthy();
      row20!.onClick!(null, makeFakeCx());
      expect(runCalls).toEqual([{ cmd: "terminal.peek", args: { terminal: "t20" } }]);
      expect((sharedStore.get("bot.workspace") as any).mode).toBe("bot");

      // Hover Keep on pane-less worker triggers terminal.keep + shared request + bot-chat.refresh_board
      runCalls.length = 0;
      row20!.onHover!(true, makeFakeCx());
      const hoveredRows = list.rows(theme, false);
      const keepBtn = hoveredRows.map((r: unknown) => findById(r, "keep-t20")).find(Boolean);
      expect(keepBtn).toBeTruthy();
      keepBtn!.onClick!(null, makeFakeCx());
      expect(runCalls[0]).toEqual({ cmd: "terminal.keep", args: { terminal: "t20" } });
      expect(runCalls[1]).toEqual({ cmd: "bot-chat.refresh_board", args: undefined });
      expect((sharedStore.get("bot.worker_keep_request") as any)?.terminal_id).toBe("t20");
      expect((sharedStore.get("bot.worker_keep_request") as any)?.work_id).toBe("w-20");

      // Click kept worker -> switches to Space mode and focuses pane p2
      runCalls.length = 0;
      const row2 = hoveredRows.map((r: unknown) => findById(r, "agent-t2")).find(Boolean);
      row2!.onClick!(null, makeFakeCx());
      expect(runCalls.some((c) => c.cmd === "layout.select" && c.args?.stack === "main-stack" && c.args?.child === "main")).toBe(true);
      expect(runCalls.some((c) => c.cmd === "tab.select" && c.args?.id === "tab-1")).toBe(true);
      expect(runCalls.some((c) => c.cmd === "pane.focus" && c.args?.pane === "p2")).toBe(true);

      // Grouped mode: t20 in space-sp-main, t30 in space-bot-unscoped ("Bot Workers")
      sharedStore.set("agents.sort", "grouped");
      const groupedRows = list.rows(theme, false);
      const groupedIds = groupedRows.flatMap((r: unknown) => collectIds(r));
      expect(groupedIds).toContain("agent-section-space-sp-main");
      expect(groupedIds).toContain("agent-section-space-bot-unscoped");
      expect(groupedRows.flatMap((r: unknown) => collectTexts(r))).toContain("Bot Workers");

      // Narrow rail: renders compact cell without throwing when tab_name is empty
      const railRows = list.rows(theme, true);
      expect(railRows.length).toBe(4);
      const rail30 = railRows.map((r: unknown) => findById(r, "agent-t30")).find(Boolean);
      expect(rail30?.tooltip).toContain("Bot (ops)");
      expect(rail30?.tooltip).toContain("Bot Workers");
    });

    it("counts pane-less Bot Workers in SheetSide title and suppresses empty state when only Bot Workers exist", () => {
      sharedStore.set("agents.sort", "grouped");
      currentAgents = [];
      currentTerminals = [
        {
          address: "t99", state: "live", status: "error", name: "solo-worker",
          labels: { "herdr.bot": "main", "herdr.bot_agent": "claude", "herdr.bot_repo": "/other/repo" },
        },
      ];
      currentProps = { part: "agents" };
      const view = new SheetSide();
      view.init(currentProps, makeFakeCx());
      const tree = view.render();
      const texts = collectTexts(tree);
      expect(texts).toContain("1");
      expect(texts).toContain("1 needs you");
      expect(texts).not.toContain("Agents show up here once they report their status.");
    });
  });

  describe("bot-sheet-side/spaces.js badge, rail glyph, and Bot mode focus highlight", () => {
    it("renders compact Bot Worker badge with urgency, clicks badge without space.select, and highlights focused Space in Bot mode", () => {
      currentSpaces = [
        { id: "sp-1", name: "repo-a", folder: "/repos/a", machine: null, active: false, status: "idle", tabs: [{ id: "tab-a" }] },
        { id: "sp-2", name: "repo-b", folder: "/repos/b", machine: null, active: true, status: "idle", tabs: [{ id: "tab-b" }] },
      ];
      currentLayout = {
        id: "root",
        children: [
          { id: "work-top", active: "bot-tabs", children: [] },
          { id: "main-stack", active: "bot-term", children: [] },
        ],
      };
      currentFocused = { shown: "t70" };
      currentTerminals = [
        {
          address: "t70", state: "live", status: "working", name: "w-70",
          labels: { "herdr.bot": "main", "herdr.bot_agent": "codex", "herdr.bot_git_common": "/repos/a/.git" },
        },
        {
          address: "t71", state: "live", status: "blocked", name: "w-71",
          labels: { "herdr.bot": "ops", "herdr.bot_agent": "claude", "herdr.bot_git_common": "/repos/a/.git" },
        },
      ];
      const spList = new SpaceList(makeFakeCx(), false);
      spList.git = {
        [JSON.stringify([null, "/repos/a"])]: { name: "a", branch: "main", ahead: 0, behind: 0, repo: JSON.stringify([null, "/repos/a/.git"]), linked: false },
        [JSON.stringify([null, "/repos/b"])]: { name: "b", branch: "main", ahead: 0, behind: 0, repo: JSON.stringify([null, "/repos/b/.git"]), linked: false },
      };

      const rows = spList.rows(theme, false, currentSpaces);
      const sp1Row = rows.map((r: unknown) => findById(r, "space-sp-1")).find(Boolean);
      const sp1Badge = findById(sp1Row, "space-bot-badge-sp-1");
      const sp2Badge = rows.map((r: unknown) => findById(r, "space-bot-badge-sp-2")).find(Boolean);
      expect(sp1Badge).toBeTruthy();
      expect(sp2Badge).toBeFalsy();
      expect(sp1Row?.borderColor).toBe(theme.accent);
      expect(collectTexts(sp1Badge)).toContain("!");
      expect(sp1Badge?.tooltip).toContain("bot:ops");
      expect(sp1Badge?.tooltip).toContain("blocked");

      // Clicking badge peeks most urgent worker (t71) without triggering space.select
      sp1Badge!.onClick!(null, makeFakeCx());
      expect(runCalls).toEqual([{ cmd: "terminal.peek", args: { terminal: "t71" } }]);

      // Compact rail upgrades glyph and tooltip urgency
      const railRows = spList.rows(theme, true, currentSpaces);
      const railSp1 = railRows.map((r: unknown) => findById(r, "space-sp-1")).find(Boolean);
      expect(collectTexts(railSp1)).toContain("●");
      expect(railSp1?.tooltip).toContain("blocked");
    });
  });

  describe("bot-chat sidebar-tree, openWorkerTerminal, and providers parity", () => {
    it("mergeWorkers prefers live term.status over stale DB snapshot, skips dead workers, and keeps >6 workers", () => {
      const dbWorkers = [
        { work_id: "w1", terminal_id: "t1", branch: "bot/1", title: "One", agent: "codex", status: "working", created_at: 10 },
        { work_id: "w-dead", terminal_id: "t-dead", branch: "bot/dead", title: "Dead", agent: "codex", status: "working", created_at: 5 },
        { work_id: "w-wt", terminal_id: "t-wt", branch: "bot/wt", title: "Dirty", agent: "claude", status: "worktree_retained", close_status: "worktree_retained", created_at: 4 },
      ];
      const liveTerms = [
        { address: "t1", state: "live", status: "idle", labels: { "herdr.bot": "main", "herdr.bot_agent": "codex", "herdr.bot_repo": "/repos/api" } },
        ...Array.from({ length: 7 }, (_, i) => ({
          address: `t10${i}`,
          state: "live",
          status: i === 6 ? "blocked" : "working",
          labels: { "herdr.bot": "main", "herdr.bot_agent": "agy" },
        })),
      ];
      const merged = sidebarTreeMod.mergeWorkers(dbWorkers, liveTerms, "main", {
        spacesList: [{ id: "sp-api", name: "api", folder: "/repos/api", machine: null, tabs: [] }],
        panesList: [],
        spaceGitIndex: {},
        workersIndex: {},
        focusedState: { shown: "t1" },
      });
      // Dead terminal excluded, retained dirty worktree preserved, all 8 live + 1 retained = 9 (no .slice(0, 6))
      expect(merged.length).toBe(9);
      expect(merged.some((w: any) => w.terminal === "t-dead")).toBe(false);
      const t1 = merged.find((w: any) => w.terminal === "t1");
      expect(t1.status).toBe("idle");
      expect(t1.focused).toBe(true);
      expect(t1.spaceName).toBe("api");
      expect(merged[0].terminal).toBe("t106"); // live blocked sorts first

      // Sidebar tree shows +N more toggle when >6 workers and expands when toggled
      const treeCollapsed = sidebarTreeMod.renderSidebarTree({
        connectionState: "connected",
        boardData: { bots: [{ id: "main", name: "Herdr Bot", needs_you_count: 0, working_count: 1, badge_count: 0, home_chat: { chat_id: "default", workers: dbWorkers }, threads: [] }] },
        boardChats: new Map(),
        threadMeta: {},
        closedChats: {},
        sharedModel: { loaded: false, config: { active: { provider: "auto", model: "" }, providers: [] } },
        expandedBots: { main: true },
        expandedWorkersBots: {},
        terminals: liveTerms,
        panes: [],
        spaces: [{ id: "sp-api", name: "api", folder: "/repos/api", machine: null, tabs: [] }],
        spaceGitIndex: {},
        spaceColors: { "sp-api": "ansi6" },
        workersIndex: {},
        focused: { shown: "t1" },
      }, theme, { onOpenWorker: () => {}, onToggleWorkersExpand: () => {} });
      expect(collectTexts(treeCollapsed)).toContain("+3 more");
      expect(findById(treeCollapsed, "bot-worker-main-live-t106")).toBeTruthy();
      expect(findById(treeCollapsed, "bot-worker-main-w-wt")).toBeFalsy();

      const treeExpanded = sidebarTreeMod.renderSidebarTree({
        connectionState: "connected",
        boardData: { bots: [{ id: "main", name: "Herdr Bot", needs_you_count: 0, working_count: 1, badge_count: 0, home_chat: { chat_id: "default", workers: dbWorkers }, threads: [] }] },
        boardChats: new Map(),
        threadMeta: {},
        closedChats: {},
        sharedModel: { loaded: false, config: { active: { provider: "auto", model: "" }, providers: [] } },
        expandedBots: { main: true },
        expandedWorkersBots: { main: true },
        terminals: liveTerms,
        panes: [],
        spaces: [{ id: "sp-api", name: "api", folder: "/repos/api", machine: null, tabs: [] }],
        spaceGitIndex: {},
        spaceColors: { "sp-api": "ansi6" },
        workersIndex: {},
        focused: { shown: "t1" },
      }, theme, { onOpenWorker: () => {}, onToggleWorkersExpand: () => {} });
      expect(collectTexts(treeExpanded)).toContain("收起");
      expect(findById(treeExpanded, "bot-worker-main-w-wt")).toBeTruthy();

      // Narrow rail reflects live blocked worker even when boardData says 0 needs_you
      const rail = sidebarTreeMod.renderSidebarNarrowRail({
        connectionState: "connected",
        boardData: { bots: [{ needs_you_count: 0, working_count: 0, badge_count: 0 }] },
        terminals: [{ address: "t106", state: "live", status: "blocked", labels: { "herdr.bot": "main" } }],
        inspectorOpen: false,
      }, theme, { onExpandSidebar: () => {}, onNewThreadTab: () => {} });
      expect(findById(rail, "bots-rail-btn")?.tooltip).toContain("1 needs you");
    });

    it("openWorkerTerminal focuses pane when kept and peeks without switching mode when pane-less", () => {
      let switched = 0;
      const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
      const resPeek = botTabsMod.openWorkerTerminal("t-bg", {
        panes: () => [],
        run: (cmd: string, args?: Record<string, unknown>) => calls.push({ cmd, args }),
        switchToSpaceMode: () => { switched += 1; },
      });
      expect(resPeek).toBe("peek");
      expect(switched).toBe(0);
      expect(calls).toEqual([{ cmd: "terminal.peek", args: { terminal: "t-bg" } }]);

      calls.length = 0;
      const resPane = botTabsMod.openWorkerTerminal("t-kept", {
        panes: () => [{ pane: "p-9", tab: "tab-9", terminal: "t-kept" }],
        run: (cmd: string, args?: Record<string, unknown>) => calls.push({ cmd, args }),
        switchToSpaceMode: () => { switched += 1; },
      });
      expect(resPane).toBe("pane");
      expect(switched).toBe(1);
      expect(calls).toEqual([
        { cmd: "tab.select", args: { id: "tab-9" } },
        { cmd: "pane.focus", args: { pane: "p-9" } },
      ]);
    });

    it("findUnkeptPaneWorkers detects live Workers attached to a pane via native Keep-as-tab and cards.js includes gemini", () => {
      const boardData = {
        bots: [{
          id: "main",
          home_chat: {
            workers: [
              { work_id: "w-1", terminal_id: "t1", agent: "codex", status: "working", human_kept: 0 },
              { work_id: "w-2", terminal_id: "t2", agent: "claude", status: "working", human_kept: 1 },
              { work_id: "w-3", terminal_id: "t3", agent: "agy", status: "working", human_kept: 0 },
            ],
          },
        }],
      };
      const pending = wsStateMod.findUnkeptPaneWorkers(
        boardData,
        [{ pane: "p1", terminal: "t1" }, { pane: "p2", terminal: "t2" }],
        [{ address: "t1", state: "live" }, { address: "t2", state: "live" }, { address: "t3", state: "live" }],
      );
      expect(pending).toEqual([{ terminal_id: "t1", work_id: "w-1" }]);
      expect(cardsMod.DEFAULT_MODEL_PROVIDERS.some((p: any) => p.id === "gemini")).toBe(true);
    });
  });
}
