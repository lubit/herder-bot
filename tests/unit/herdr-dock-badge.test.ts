import * as bunTest from "bun:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type Agent = { address: string; status: string; app?: string };
type Terminal = { address?: string; status?: unknown; state?: string; labels?: Record<string, string>; argv?: string[] };
type WorkerIndex = Record<string, unknown>;

type LayoutNode = {
  id: string;
  type?: string;
  content?: { mod?: string; props?: { role?: string } };
  children?: LayoutNode[];
  floating?: LayoutNode[];
  hidden?: boolean;
  size?: { px?: number };
  gap?: number;
  divider?: unknown;
  resizable?: boolean;
  background?: string;
  cloned_from?: { name: string; version: string };
};

interface WorkerRules {
  BOT_WORKERS_INDEX_KEY: string;
  isLiveTerminal(terminal: Terminal | null): boolean;
  isBotWorkerTerminal(terminal: Terminal | null): boolean;
  normalizeWorkerStatus(status: unknown, needsYou?: boolean): string;
}

interface BadgeLogic extends WorkerRules {
  layoutHasBotSidebar(layout: LayoutNode | null): boolean;
  extractBoardNeedsYouTerminalIds(data: unknown): Set<string>;
  computeDockBadge(data: {
    agentsList?: Agent[];
    terminalsList?: Terminal[];
    workersIndex?: WorkerIndex | null;
    boardNeedsYouIds?: Set<string>;
  }): { count: number; addresses: string[]; label: string | null };
}

const appHome = process.env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app");
const dockDir = join(appHome, "mods", "herdr-dock-badge");
const bannerDir = join(appHome, "mods", "banner-agents");
const layoutPath = (name: string) => join(appHome, "layouts", name + ".json");
const logicPath = join(dockDir, "badge-logic.js");
const runtimeEnv = "HERDR_DOCK_BADGE_TEST_RUNTIME";

function worker(address: string, status: unknown, overrides: Partial<Terminal> = {}): Terminal {
  return { address, status, state: "live", labels: { "herdr.bot": "main" }, ...overrides };
}

const sidebarLayout: LayoutNode = {
  id: "sidebar",
  type: "block",
  content: { mod: "bot-chat", props: { role: "sidebar" } },
};

function registerLogicTests() {
  describe("Dock badge counting", () => {
    let logic: BadgeLogic;
    beforeAll(async () => { logic = await import(logicPath) as BadgeLogic; });

    function expectBadge(data: Parameters<BadgeLogic["computeDockBadge"]>[0], addresses: string[]) {
      const { count, addresses: actual, label } = logic.computeDockBadge(data);
      expect(count).toBe(addresses.length);
      expect([...actual].sort()).toEqual([...addresses].sort());
      expect(label).toBe(addresses.length ? "+" + addresses.length : null);
    }

    it("counts native done and blocked agents once, ignoring working and idle", () => {
      expectBadge({ agentsList: [
        { address: "t1", status: "done" },
        { address: "t2", status: "blocked" },
        { address: "t1", status: "done" },
        { address: "t3", status: "working" },
        { address: "t4", status: "idle" },
      ] }, ["t1", "t2"]);
    });

    it("counts live workers needing attention even when the shared index is missing", () => {
      expectBadge({ terminalsList: [
        worker("t1", "needs_you"),
        worker("t2", { state: "blocked" }),
        worker("t3", "error"),
        worker("t4", "failed"),
        worker("t5", "working"),
      ] }, ["t1", "t2", "t3", "t4"]);
    });

    it("unions agents, shared workers and Board by full address", () => {
      expectBadge({
        agentsList: [{ address: "t7", status: "blocked" }],
        terminalsList: [worker("t7", "blocked"), worker("vps/t7", "idle"), worker("t8", "idle")],
        workersIndex: { t7: { needs_you: true }, "vps/t7": { board_status: "needs_you" } },
        boardNeedsYouIds: new Set(["t7", "t8"]),
      }, ["t7", "vps/t7", "t8"]);
    });

    it("counts a kept idle worker needing you and ignores completed workers already seen or unkept", () => {
      expectBadge({
        agentsList: [{ address: "t1", status: "idle" }, { address: "t2", status: "idle" }],
        terminalsList: [worker("t1", "idle"), worker("t2", { state: "done" }), worker("t3", "done")],
        workersIndex: {
          t1: { human_kept: true, needs_you: true },
          t2: { human_kept: true, status: "done" },
          t3: { human_kept: false, status: "done" },
        },
      }, ["t1"]);
    });

    it("ignores dead terminals, orphaned entries, and Bot Chat", () => {
      const addresses = ["t-dead", "t-orphan", "t-chat"];
      expectBadge({
        terminalsList: [
          worker("t-dead", "blocked", { state: "exited" }),
          worker("t-chat", "failed", { labels: { "herdr.bot": "main", "herdr.bot_chat": "1" } }),
        ],
        workersIndex: Object.fromEntries(addresses.map(address => [address, { needs_you: true }])),
        boardNeedsYouIds: new Set(addresses),
      }, []);
    });

    it("ignores a stale shared index entry after a worker address is reused", () => {
      expectBadge({
        terminalsList: [
          worker("t1", "idle", { labels: { "herdr.bot": "main", "herdr.bot_work": "new-work" } }),
          worker("t2", "idle", { labels: { "herdr.bot": "main", "herdr.bot_work": "same-work" } }),
        ],
        workersIndex: {
          t1: { work_id: "old-work", needs_you: true },
          t2: { work_id: "same-work", needs_you: true },
        },
      }, ["t2"]);
    });

    it("ignores inherited prototype keys and handles own entries safely", () => {
      const terminalsList = [worker("__proto__", "idle"), worker("constructor", "idle")];
      const ownIndex = JSON.parse('{"__proto__":{"needs_you":true},"constructor":{"needs_you":true}}') as WorkerIndex;
      expectBadge({ terminalsList, workersIndex: Object.create(ownIndex) as WorkerIndex }, []);
      expectBadge({ terminalsList, workersIndex: ownIndex }, ["__proto__", "constructor"]);
    });

    it("extracts Board needs-you entries and workers beyond the summary list", () => {
      const board = { needs_you: [{ terminal_id: " t1 " }, { terminal_id: "" }] };
      const workers = [
        { terminal_id: "t1", needs_you: true },
        { terminal_id: "t2", board_status: "needs_you" },
        { terminal_id: "t3", status: "working" },
      ];
      const ids = logic.extractBoardNeedsYouTerminalIds({ board, bots: [{ home_chat: { workers } }] });
      expect([...ids].sort()).toEqual(["t1", "t2"]);
    });

    it("recognizes an available Bot sidebar through its layout tree", () => {
      const root: LayoutNode = { id: "root", type: "column", children: [sidebarLayout] };
      expect(logic.layoutHasBotSidebar(root)).toBe(true);
      expect(logic.layoutHasBotSidebar({ ...root, hidden: true })).toBe(false);
      expect(logic.layoutHasBotSidebar(null)).toBe(false);
    });
  });
}

type Task = (cx: MockContext) => void | Promise<void>;
interface MockContext {
  notify(): void;
  spawn(body: Task): void;
  timer: { every(ms: number, callback: Task): { cancel(): void } };
}
interface ViewInstance {
  init(props: object, cx: MockContext): void;
  render(cx: MockContext): unknown;
}
interface DockInstance extends ViewInstance {
  close(): void;
}

function mockContext() {
  const timers: { ms: number; callback: Task; cancelled: boolean }[] = [];
  const tasks: Promise<void>[] = [];
  const cx: MockContext = {
    notify() {},
    spawn(body) { tasks.push(Promise.resolve().then(() => body(cx))); },
    timer: {
      every(ms, callback) {
        const timer = { ms, callback, cancelled: false };
        timers.push(timer);
        return { cancel() { timer.cancelled = true; } };
      },
    },
  };
  return {
    cx, timers,
    async tick() {
      for (const timer of timers.filter(timer => !timer.cancelled)) await timer.callback(cx);
    },
    async drain() { await Promise.all(tasks.splice(0)); },
  };
}

function uiBuilder() {
  const builder = new Proxy({}, {
    get(_target, key) {
      if (key === "when") return (enabled: boolean, apply: (el: object) => object) => enabled ? apply(builder) : builder;
      return () => builder;
    },
  });
  return builder;
}

const visibleWindow = { platform: "macos", visible: true, active: true };
const fakeHome = "/Users/herdr-badge-test";
const endpointPath = join(fakeHome, ".local", "state", "herdr-bot", "endpoint.json");
const endpointJson = JSON.stringify({ port: 31337, token: "test-token" });
const liveReads = ["agents", "shared:bot.workers_index", "terminals"];

function mockHost() {
  return {
    checking: false,
    window: visibleWindow as typeof visibleWindow | null,
    layout: sidebarLayout as LayoutNode | null,
    now: 100_000,
    agents: [] as Agent[],
    terminals: [] as Terminal[],
    workersIndex: undefined as WorkerIndex | undefined,
    endpoint: null as string | null,
    board: { needs_you: [] } as unknown,
    offline: false,
    reads: [] as string[],
    endpointReads: [] as string[],
    requests: [] as { url: string; method: string | undefined; authorization: string | null }[],
    badges: [] as (string | null)[],
    commands: [] as { program: string; args: string[] }[],
  };
}

function registerRuntimeTests() {
  // Bun's module mocks are process-wide. Run these tests in a child so the
  // sidebar and reconnect suites retain their own Herdr host implementations.
  const { mock } = bunTest as unknown as {
    mock: { module(name: string, factory: () => Record<string, unknown>): void };
  };
  let host = mockHost();
  const noop = () => null;
  mock.module("herdr", () => ({
    agents: () => { host.reads.push("agents"); return host.agents; },
    terminals: () => { host.reads.push("terminals"); return host.terminals; },
    shared: (key: string) => {
      host.reads.push("shared:" + key);
      return key === "bot.workers_index" ? host.workersIndex : undefined;
    },
    checking: () => host.checking,
    window: () => host.window,
    layout: () => host.layout,
    home: () => fakeHome,
    readTextFile: async (path: string) => { host.endpointReads.push(path); return host.endpoint; },
    setBadge: (label: string | null) => { host.badges.push(label); },
    exec: async (program: string, args: string[]) => {
      host.commands.push({ program, args });
      return { code: 0, stdout: "", stderr: "" };
    },
    props: () => ({}), theme: () => ({}), panes: () => [], spaces: () => [],
    focused: noop, run: noop, setShared: noop, setAgentOrder: noop, openOverlay: noop, closeOverlay: noop,
  }));
  mock.module("gpui-kit", () => ({ View: class {}, div: uiBuilder, svg: uiBuilder, image: uiBuilder }));
  mock.module("gpui-base", () => ({ v_flex: uiBuilder, h_flex: uiBuilder }));

  const dateNow = Date.now;
  const fetch = globalThis.fetch;
  const views: DockInstance[] = [];
  beforeEach(() => {
    host = mockHost();
    Date.now = () => host.now;
    globalThis.fetch = async (input, init) => {
      host.requests.push({ url: String(input), method: init?.method, authorization: new Headers(init?.headers).get("Authorization") });
      if (host.offline) throw new Error("Board offline");
      return Response.json(host.board);
    };
    const storage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
  });
  afterEach(() => {
    for (const view of views.splice(0)) view.close();
    Date.now = dateNow;
    globalThis.fetch = fetch;
  });

  describe("DockBadge lifecycle", () => {
    let DockBadge: new () => DockInstance;
    beforeAll(async () => { ({ default: DockBadge } = await import(join(dockDir, "main.js"))); });

    function mount() {
      const context = mockContext();
      const view = new DockBadge();
      views.push(view);
      view.init({}, context.cx);
      return { ...context, view };
    }

    it("registers a timer at cold start and reads every live source on the first render", () => {
      host.window = null;
      host.agents = [{ address: "t1", status: "done" }];
      host.terminals = [worker("t2", "idle")];
      host.workersIndex = { t2: { needs_you: true } };
      const { view, cx, timers } = mount();
      expect(timers.map(timer => timer.ms)).toEqual([1000]);
      host.window = visibleWindow;
      host.reads.length = 0;
      view.render(cx);
      expect([...host.reads].sort()).toEqual(liveReads);
      expect(host.badges).toEqual(["+2"]);
      view.render(cx);
      expect(host.badges).toEqual(["+2"]);
    });

    for (const [name, window] of [["hidden", { ...visibleWindow, visible: false }], ["unavailable", null]] as const) {
      it("refreshes and clears when the window is " + name + ", but skips a visible window", async () => {
        host.agents = [{ address: "t1", status: "blocked" }];
        const context = mount();
        context.view.render(context.cx);
        host.agents = [];
        host.reads.length = 0;
        host.now += 1000;
        await context.tick();
        expect(host.reads).toEqual([]);
        expect(host.badges).toEqual(["+1"]);
        host.window = window;
        host.now += 1000;
        await context.tick();
        await context.drain();
        expect([...host.reads].sort()).toEqual(liveReads);
        expect(host.badges).toEqual(["+1", null]);
      });
    }

    it("does not write a badge, start a timer or poll the Board during herdr-app check", async () => {
      host.checking = true;
      host.layout = null;
      host.window = null;
      host.endpoint = endpointJson;
      host.agents = [{ address: "t1", status: "done" }];
      const context = mount();
      context.view.render(context.cx);
      await context.tick();
      await context.drain();
      context.view.close();
      expect(context.timers).toEqual([]);
      expect(host.badges).toEqual([]);
      expect(host.endpointReads).toEqual([]);
      expect(host.requests).toEqual([]);
    });

    it("keeps the new instance's badge when the old instance closes and clears on final close", () => {
      host.agents = [{ address: "t1", status: "done" }];
      const previous = mount();
      previous.view.render(previous.cx);
      const next = mount();
      host.agents.push({ address: "t2", status: "blocked" });
      next.view.render(next.cx);
      previous.view.close();
      expect(previous.timers.map(timer => timer.cancelled)).toEqual([true]);
      expect(next.timers.map(timer => timer.cancelled)).toEqual([false]);
      expect(host.badges).toEqual(["+1", "+2"]);
      next.view.close();
      expect(next.timers.map(timer => timer.cancelled)).toEqual([true]);
      expect(host.badges).toEqual(["+1", "+2", null]);
    });

    for (const name of ["without a Bot sidebar", "with a hidden window"] as const) {
      it("polls the Board " + name, async () => {
        host.terminals = [worker("t7", "idle")];
        host.endpoint = endpointJson;
        host.board = { ok: true, board: { needs_you: [{ terminal_id: "t7" }] } };
        if (name === "without a Bot sidebar") host.layout = null;
        const context = mount();
        context.view.render(context.cx);
        if (name === "with a hidden window") {
          expect(host.endpointReads).toEqual([]);
          expect(host.requests).toEqual([]);
          host.window = { ...visibleWindow, visible: false };
          host.now += 1000;
          await context.tick();
        }
        await context.drain();
        expect(host.endpointReads).toEqual([endpointPath]);
        expect(host.requests).toEqual([{
          url: "http://127.0.0.1:31337/v1/orca/board?closed_limit=0", method: "GET", authorization: "Bearer test-token",
        }]);
        expect(host.badges).toEqual([null, "+1"]);
      });
    }

    for (const offline of [false, true]) {
      it("keeps native badges when " + (offline ? "the Board fetch rejects" : "endpoint.json is missing"), async () => {
        host.layout = null;
        host.endpoint = offline ? endpointJson : null;
        host.offline = offline;
        host.agents = [{ address: "t1", status: "blocked" }];
        const context = mount();
        context.view.render(context.cx);
        await context.drain();
        expect(host.endpointReads).toEqual([endpointPath]);
        expect(host.requests).toHaveLength(offline ? 1 : 0);
        expect(host.badges).toEqual(["+1"]);
      });
    }
  });

  it("matches the Bot sidebar's terminal recognition and status normalization", async () => {
    const badge = await import(logicPath) as WorkerRules;
    const sidebar = await import(join(appHome, "mods", "bot-sheet-side", "bot-workers.js")) as WorkerRules;
    expect(badge.BOT_WORKERS_INDEX_KEY).toBe(sidebar.BOT_WORKERS_INDEX_KEY);
    const terminals = [
      null, {}, worker("t1", "idle"), worker("t2", "idle", { state: "exited" }),
      worker("t3", "idle", { labels: { bot_attempt: "1" }, state: undefined }),
      worker("t4", "idle", { labels: { "herdr.bot_attempt": "1" } }),
      worker("t5", "idle", { labels: {}, argv: ["/test/bin/hc-bot-wrap"] }),
      worker("t6", "idle", { labels: { "herdr.bot_chat": "1" }, argv: ["hc-bot-wrap"] }),
      worker("t7", "idle", { labels: {}, argv: ["bash"] }),
    ];
    for (const terminal of terminals) {
      expect(badge.isLiveTerminal(terminal)).toBe(sidebar.isLiveTerminal(terminal));
      expect(badge.isBotWorkerTerminal(terminal)).toBe(sidebar.isBotWorkerTerminal(terminal));
    }
    for (const status of [null, " Needs_You ", "blocked", "error", "failed", "running", "starting", "working", "succeeded", "idle", { state: "done" }]) {
      expect(badge.normalizeWorkerStatus(status)).toBe(sidebar.normalizeWorkerStatus(status));
      expect(badge.normalizeWorkerStatus(status, true)).toBe(sidebar.normalizeWorkerStatus(status, true));
    }
  });

  it("banner-agents still notifies in an inactive window and never writes the badge", async () => {
    const main = join(bannerDir, "main.js");
    expect(readFileSync(main, "utf8")).not.toMatch(/\bsetBadge\b/);
    const { default: Banner } = await import(main) as { default: new () => ViewInstance };
    host.window = { ...visibleWindow, active: false };
    host.agents = [{ address: "t1", status: "working", app: "Codex" }];
    const context = mockContext();
    const banner = new Banner();
    banner.init({}, context.cx);
    banner.render(context.cx);
    host.agents = [{ ...host.agents[0]!, status: "done" }];
    banner.render(context.cx);
    banner.render(context.cx);
    await context.drain();
    expect(host.commands).toHaveLength(1);
    expect(host.commands[0]?.program).toBe("/usr/bin/osascript");
    expect(host.commands[0]?.args).toContain("任务已完成");
    expect(host.badges).toEqual([]);
  });
}

function readLayout(name: string): LayoutNode {
  return JSON.parse(readFileSync(layoutPath(name), "utf8")) as LayoutNode;
}

function dockMounts(node: LayoutNode, parents: LayoutNode[] = []): { node: LayoutNode; parents: LayoutNode[] }[] {
  const here = node.content?.mod === "herdr-dock-badge" ? [{ node, parents }] : [];
  return here.concat([...(node.children ?? []), ...(node.floating ?? [])].flatMap(child => dockMounts(child, [...parents, node])));
}

function registerLayoutTests() {
  describe("Dock badge layout validation", () => {
    const destinations = [
      ["herdr-bot", "work", "work-bottom", 8],
      ["herdr-skillshare", "work", "dock-badge", 0],
      ["mac-banners", "work", "dock-badge", 0],
      ["mac-banners-journal", "work", "dock-badge", 0],
      ["main-dock", "work", "work-bottom", 8],
      ["terminals-dock", "work", "dock-badge", 0],
      ["win98-dock", "screen", "dock-badge", 0],
    ] as const;
    for (const [name, parentId, nodeId, px] of destinations) {
      it(name + " has exactly one permanent, visible Dock badge mount", () => {
        const mounts = dockMounts(readLayout(name));
        expect(mounts).toHaveLength(1);
        const { node, parents } = mounts[0]!;
        expect(node).toMatchObject({ id: nodeId, type: "block", size: { px } });
        expect(parents.map(parent => parent.id)).toEqual(["root", parentId]);
        expect([...parents, node].some(node => node.hidden === true || node.type === "stack")).toBe(false);
        expect(parents.at(-1)?.children?.at(-1)).toBe(node);
      });
    }

    it("preserves the Terminals root spacing and Win98 desktop, taskbar and background", () => {
      const terminals = readLayout("terminals-dock");
      expect(terminals.gap).toBe(8);
      expect(terminals.children?.map(node => node.id)).toEqual(["tabs", "work"]);
      const work = terminals.children?.[1];
      expect(["row", "column"]).toContain(work?.type);
      expect(work?.children?.map(node => node.id)).toEqual(["main", "dock-badge"]);
      expect(work?.gap ?? 0).toBe(0);
      expect(work?.divider).toBeUndefined();
      expect(work?.resizable).toBe(false);
      const win98 = readLayout("win98-dock");
      expect(win98.background).toBe("#008080");
      expect(win98.children?.map(node => node.id)).toEqual(["screen", "taskbar"]);
      expect(win98.children?.[0]?.children?.map(node => node.id)).toEqual(["desktop", "main", "dock-badge"]);
    });

    it("keeps the clones outside the installed manifest and preserves the shipped layouts", () => {
      const installed = JSON.parse(readFileSync(join(appHome, "installed.json"), "utf8")) as Record<string, { json_ordered?: string }>;
      // The byte hashes apply only to the 0.1.21 shipped layouts. Later app
      // releases can update the shipped files while the personal copies stay put.
      const shipped = [
        ["main", "eb8e7739ee4aa779", "08cdd5c44005cc9ab5c12ced4b085ecd10c9e3bf55b3db2873c03cd3c8e25036"],
        ["terminals", "c2ceb9448caf0f0c", "8f5a244efc1efb959b1002d53c3493d0fe6c491120f673254e4ebef045dff747"],
        ["win98", "657fdb5a0f469344", "3f181d0a6d2d4d566b9d0e466aa62cac689201dde49f4cae0e45124811ac4c90"],
      ] as const;
      for (const [name, installedHash, sha256] of shipped) {
        expect(installed["layout:" + name]).toBeDefined();
        expect(installed["layout:" + name + "-dock"]).toBeUndefined();
        expect(readLayout(name + "-dock").cloned_from).toEqual({ name, version: "0.1.21" });
        expect(dockMounts(readLayout(name))).toEqual([]);
        if (installed["layout:" + name]?.json_ordered === installedHash) {
          expect(createHash("sha256").update(readFileSync(layoutPath(name))).digest("hex")).toBe(sha256);
        }
      }
    });
  });
}

const spawnOptions = { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" } as const;

function requireSuccessfulCommand(command: string, args: string[], env = process.env) {
  const result = spawnSync(command, args, { ...spawnOptions, env });
  if (result.status !== 0 || result.error) {
    throw new Error([command + " " + args.join(" "), result.error?.message, result.stdout, result.stderr].filter(Boolean).join("\n"));
  }
}

if (process.env[runtimeEnv] === "1") {
  registerRuntimeTests();
} else if (process.env.HERDR_APP_HOME || existsSync(dockDir) || existsSync(layoutPath("herdr-bot"))) {
  registerLogicTests();
  registerLayoutTests();
  it("DockBadge lifecycle, sidebar parity and banners pass with isolated Bun module mocks", () => {
    requireSuccessfulCommand(process.execPath, ["test", fileURLToPath(import.meta.url)], { ...process.env, [runtimeEnv]: "1" });
  }, 25_000);

  const localApp = join(homedir(), ".local", "bin", "herdr-app");
  for (const modPath of [dockDir, bannerDir]) {
    it("herdr-app check accepts " + modPath.split("/").at(-1), () => {
      requireSuccessfulCommand(existsSync(localApp) ? localApp : "herdr-app", ["check", modPath]);
    }, 25_000);
  }
} else {
  const { skip } = describe as typeof describe & { skip: typeof describe };
  skip("Dock badge integration (requires the installed Herdr Bot layouts and mods)", () => {
    it("loads the local Herdr install", () => {});
  });
}
