import * as bunTest from "bun:test";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type SharedStore = Map<string, unknown>;

const bunMock = (bunTest as unknown as {
  mock: { module(specifier: string, factory: () => Record<string, unknown>): void };
}).mock;

const sharedStore: SharedStore = new Map();
let isChecking = false;
let currentProps: Record<string, unknown> = {};
let endpointRaw: string | null = null;
const runCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
let execHandler: (cmd: string, args?: string[], opts?: { timeout?: number }) => Promise<{ code: number; stdout: string; stderr: string }> = async () => ({
  code: 0,
  stdout: "",
  stderr: "",
});
const execCalls: Array<{ cmd: string; args?: string[]; opts?: { timeout?: number } }> = [];

const g = globalThis as Record<string, any>;
const uiDiv = () => (g.__gpuiTestKit?.div ? g.__gpuiTestKit.div() : noopBuilder());
const uiImage = () => (g.__gpuiTestKit?.image ? g.__gpuiTestKit.image() : noopBuilder());
const uiSvg = () => (g.__gpuiTestKit?.svg ? g.__gpuiTestKit.svg() : noopBuilder());
const uiVFlex = () => (g.__gpuiTestBase?.v_flex ? g.__gpuiTestBase.v_flex() : noopBuilder());
const uiHFlex = () => (g.__gpuiTestBase?.h_flex ? g.__gpuiTestBase.h_flex() : noopBuilder());
const uiButtonNew = (id?: string) => (g.__gpuiTestBase?.Button?.new ? g.__gpuiTestBase.Button.new(id) : noopBuilder());
const uiScrollNew = () => (g.__gpuiTestBase?.ScrollHandle?.new ? g.__gpuiTestBase.ScrollHandle.new() : noopBuilder());

bunMock.module("herdr", () => ({
  agents: () => (g.__herdrTestMod?.agents ? g.__herdrTestMod.agents() : []),
  checking: () => (g.__herdrTestMod?.checking ? g.__herdrTestMod.checking() : isChecking),
  closeOverlay: (...a: unknown[]) => (g.__herdrTestMod?.closeOverlay ? g.__herdrTestMod.closeOverlay(...a) : null),
  exec: async (cmd: string, args?: string[], opts?: { timeout?: number }) => {
    if (g.__herdrTestMod?.exec) return g.__herdrTestMod.exec(cmd, args, opts);
    execCalls.push({ cmd, args, opts });
    return execHandler(cmd, args, opts);
  },
  focused: () => (g.__herdrTestMod?.focused ? g.__herdrTestMod.focused() : null),
  hc: async (args: string[]) => (g.__herdrTestMod?.hc ? g.__herdrTestMod.hc(args) : { code: 0, stdout: '{"machines":[]}', stderr: "" }),
  home: () => (g.__herdrTestMod?.home ? g.__herdrTestMod.home() : "/Users/test"),
  keys: () => (g.__herdrTestMod?.keys ? g.__herdrTestMod.keys() : []),
  layout: () => (g.__herdrTestMod?.layout ? g.__herdrTestMod.layout() : null),
  layoutOptions: () => (g.__herdrTestMod?.layoutOptions ? g.__herdrTestMod.layoutOptions() : {}),
  machines: () => (g.__herdrTestMod?.machines ? g.__herdrTestMod.machines() : []),
  nextCommand: () => (g.__herdrTestMod?.nextCommand ? g.__herdrTestMod.nextCommand() : new Promise(() => {})),
  openOverlay: (...a: unknown[]) => (g.__herdrTestMod?.openOverlay ? g.__herdrTestMod.openOverlay(...a) : "ov-1"),
  panes: () => (g.__herdrTestMod?.panes ? g.__herdrTestMod.panes() : []),
  props: () => (g.__herdrTestMod?.props ? g.__herdrTestMod.props() : currentProps),
  readTextFile: async (path: string) => (g.__herdrTestMod?.readTextFile ? g.__herdrTestMod.readTextFile(path) : (path.endsWith("/endpoint.json") ? endpointRaw : null)),
  run: (cmd: string, args?: Record<string, unknown>) => {
    if (g.__herdrTestMod?.run) return g.__herdrTestMod.run(cmd, args);
    runCalls.push({ cmd, args });
    return null;
  },
  setAgentOrder: (addrs: string[]) => (g.__herdrTestMod?.setAgentOrder ? g.__herdrTestMod.setAgentOrder(addrs) : null),
  settings: () => (g.__herdrTestMod?.settings ? g.__herdrTestMod.settings() : {}),
  shared: (key: string) => (g.__herdrTestMod?.shared ? g.__herdrTestMod.shared(key) : sharedStore.get(key)),
  setShared: (key: string, value: unknown) => {
    if (g.__herdrTestMod?.setShared) return g.__herdrTestMod.setShared(key, value);
    sharedStore.set(key, value);
    return null;
  },
  spaces: () => (g.__herdrTestMod?.spaces ? g.__herdrTestMod.spaces() : []),
  terminals: () => (g.__herdrTestMod?.terminals ? g.__herdrTestMod.terminals() : []),
  theme: () => (g.__herdrTestMod?.theme ? g.__herdrTestMod.theme() : {}),
  updates: () => (g.__herdrTestMod?.updates ? g.__herdrTestMod.updates() : { app: {}, mode: "manual" }),
  watchFolder: () => (g.__herdrTestMod?.watchFolder ? g.__herdrTestMod.watchFolder() : new Promise(() => {})),
  window: () => (g.__herdrTestMod?.window ? g.__herdrTestMod.window() : { visible: true, platform: "macos", titlebar: "none", buttons: false, fullscreen: false }),
}));

const noopBuilder = (): unknown => {
  const proxy: unknown = new Proxy(() => proxy, {
    get: () => () => proxy,
  });
  return proxy;
};

bunMock.module("gpui-kit", () => ({
  div: uiDiv,
  image: uiImage,
  svg: uiSvg,
  View: class {},
}));

bunMock.module("gpui-base", () => ({
  v_flex: uiVFlex,
  h_flex: uiHFlex,
  Button: { new: uiButtonNew },
  ScrollHandle: { new: uiScrollNew },
}));

interface BotEndpoint {
  port: number;
  token: string;
  pid?: number;
}

interface BotRequestResult {
  ok: boolean;
  ep: BotEndpoint | null;
  data: unknown;
  unreachable: boolean;
  error: string | null;
}

interface DaemonAutostartState {
  ownerId: string | null;
  starting: boolean;
  startedAt: number;
  expiresAt: number;
  lastFailedAt: number;
  lastSucceededAt: number;
  lastError: string | null;
}

interface WorkspaceStateModule {
  DAEMON_AUTOSTART_KEY: string;
  DAEMON_UNREACHABLE_ERROR: string;
  THREAD_META_KEY: string;
  classifyBotHttpFailure(status: number, data: unknown): { unreachable: boolean; error: string };
  clearDaemonErrorsInThreadMeta(): boolean;
  ensureDaemonRunning(opts?: {
    force?: boolean;
    staleEndpoint?: BotEndpoint | null;
    now?: () => number;
    pollMs?: number;
    waitTimeoutMs?: number;
    leaseMs?: number;
    cooldownMs?: number;
    sleep?: (ms: number) => Promise<void>;
  }): Promise<{ ok: boolean; ep: BotEndpoint | null; cooldown?: boolean; error: string | null }>;
  fetchModels(ep: BotEndpoint | null, opts?: { autoStart?: boolean; forceAutoStart?: boolean }): Promise<BotRequestResult>;
  fetchOrcaBoard(ep: BotEndpoint | null, limit?: number, opts?: { autoStart?: boolean; forceAutoStart?: boolean }): Promise<BotRequestResult>;
  openThreadTerminal(ep: BotEndpoint | null, payload: Record<string, unknown>, opts?: { autoStart?: boolean; forceAutoStart?: boolean }): Promise<BotRequestResult>;
  postSelectModel(ep: BotEndpoint | null, provider: string, model: string, opts?: { autoStart?: boolean; forceAutoStart?: boolean }): Promise<BotRequestResult>;
  readDaemonAutostartState(): DaemonAutostartState;
  readThreadMetaMap(): Record<string, Record<string, unknown>>;
  requestBotJson(
    endpoint: BotEndpoint | null,
    method: string,
    path: string,
    body?: unknown,
    opts?: { autoStart?: boolean; forceAutoStart?: boolean },
  ): Promise<BotRequestResult>;
}

interface LauncherViewModule {
  DAEMON_OFFLINE_HINT: string;
  DAEMON_STARTING_BADGE: string;
  DAEMON_STARTING_HINT: string;
  describeLauncherStatus(
    state: {
      connectionState?: string;
      daemonAutostart?: DaemonAutostartState;
      runtime?: { status?: string; isLive?: boolean; terminalId?: string | null; error?: string | null; errorKind?: string | null };
    },
    nowMs?: number,
  ): {
    daemonStarting: boolean;
    daemonError: boolean;
    businessError: boolean;
    badge: string;
    noticeKind: string;
    noticeTitle: string | null;
    noticeBody: string | null;
  };
}

interface FakeCx {
  focus_handle(): { focus(): void; release(): void };
  notify(): void;
  sleep(ms?: number): Promise<void>;
  spawn(body: (taskCx: FakeCx) => unknown): void;
  timer: {
    after(ms: number, handler: (taskCx: FakeCx) => void): void;
    every(ms: number, handler: (taskCx: FakeCx) => void): void;
  };
}

interface BotChatViewInstance {
  role: string;
  connectionState: string;
  init(props: unknown, cx: FakeCx): void;
}

const botChatModDir = join(homedir(), ".config", "herdr-app", "mods", "bot-chat");
const workspaceStatePath: string = join(botChatModDir, "workspace-state.js");
const launcherViewPath: string = join(botChatModDir, "launcher-view.js");
const mainViewPath: string = join(botChatModDir, "main.js");
const hasBotChatMod = existsSync(workspaceStatePath) && existsSync(launcherViewPath) && existsSync(mainViewPath);

if (!hasBotChatMod) {
  (describe as unknown as { skip(name: string, fn: () => void): void }).skip(
    "bot-chat reconnect, autostart, and error cleanup",
    () => {
      it("requires ~/.config/herdr-app/mods/bot-chat", () => {});
    },
  );
} else {
  const workspaceState = (await import(workspaceStatePath)) as WorkspaceStateModule;
  const launcherView = (await import(launcherViewPath)) as LauncherViewModule;
  const mainViewMod = (await import(mainViewPath)) as { default: new () => BotChatViewInstance };
  registerBotChatReconnectTests(workspaceState, launcherView, mainViewMod.default);
}

function registerBotChatReconnectTests(
  workspaceState: WorkspaceStateModule,
  launcherView: LauncherViewModule,
  BotChatView: new () => BotChatViewInstance,
): void {
const {
  DAEMON_AUTOSTART_KEY,
  DAEMON_UNREACHABLE_ERROR,
  THREAD_META_KEY,
  classifyBotHttpFailure,
  clearDaemonErrorsInThreadMeta,
  ensureDaemonRunning,
  fetchModels,
  fetchOrcaBoard,
  openThreadTerminal,
  postSelectModel,
  readDaemonAutostartState,
  readThreadMetaMap,
  requestBotJson,
} = workspaceState;

const {
  DAEMON_OFFLINE_HINT,
  DAEMON_STARTING_BADGE,
  DAEMON_STARTING_HINT,
  describeLauncherStatus,
} = launcherView;

const originalFetch = globalThis.fetch;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/html" },
  });
}

describe("bot-chat reconnect, autostart, and error cleanup", () => {
  beforeEach(() => {
    g.__herdrTestMod = undefined;
    g.__gpuiTestKit = undefined;
    g.__gpuiTestBase = undefined;
    sharedStore.clear();
    isChecking = false;
    currentProps = {};
    endpointRaw = null;
    execCalls.length = 0;
    runCalls.length = 0;
    execHandler = async () => ({ code: 0, stdout: '{"ok":true}', stderr: "" });
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("classifyBotHttpFailure", () => {
    it("treats 502, 504, and non-JSON-object 503 as daemon unreachable", () => {
      expect(classifyBotHttpFailure(502, null)).toEqual({ unreachable: true, error: DAEMON_UNREACHABLE_ERROR });
      expect(classifyBotHttpFailure(502, { error: "proxy bad gateway" })).toEqual({ unreachable: true, error: DAEMON_UNREACHABLE_ERROR });
      expect(classifyBotHttpFailure(504, null)).toEqual({ unreachable: true, error: DAEMON_UNREACHABLE_ERROR });
      expect(classifyBotHttpFailure(503, null)).toEqual({ unreachable: true, error: DAEMON_UNREACHABLE_ERROR });
      expect(classifyBotHttpFailure(503, "Service Unavailable")).toEqual({ unreachable: true, error: DAEMON_UNREACHABLE_ERROR });
      expect(classifyBotHttpFailure(503, ["not-an-object"])).toEqual({ unreachable: true, error: DAEMON_UNREACHABLE_ERROR });
    });

    it("preserves JSON 503 business errors from herdr-botd", () => {
      expect(classifyBotHttpFailure(503, { ok: false, error: "threads_unavailable" })).toEqual({
        unreachable: false,
        error: "threads_unavailable",
      });
      expect(classifyBotHttpFailure(503, { ok: false, message: "worker pool saturated" })).toEqual({
        unreachable: false,
        error: "worker pool saturated",
      });
      expect(classifyBotHttpFailure(409, { error: "already_open" })).toEqual({
        unreachable: false,
        error: "already_open",
      });
    });
  });

  describe("requestBotJson unreachable handling & retries", () => {
    it("retries with fresh endpoint.json after a proxy 502 without invoking autostart", async () => {
      const oldEp = { port: 55773, token: "old-token", pid: 100 };
      const newEp = { port: 55888, token: "new-token", pid: 200 };
      endpointRaw = JSON.stringify(newEp);

      const requestedUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes(":55773")) return textResponse(502, "<html>Bad Gateway</html>");
        return jsonResponse(200, { ok: true, bots: [] });
      }) as typeof fetch;

      const res = await fetchOrcaBoard(oldEp, 5);
      expect(res).toEqual({ ok: true, ep: newEp, data: { ok: true, bots: [] }, unreachable: false, error: null });
      expect(requestedUrls).toEqual([
        "http://127.0.0.1:55773/v1/orca/board?closed_limit=5",
        "http://127.0.0.1:55888/v1/orca/board?closed_limit=5",
      ]);
      expect(execCalls).toHaveLength(0);
    });

    it("clears ep to null on double 502/504/non-JSON-503/network failures and never exposes raw HTTP 502", async () => {
      const oldEp = { port: 55773, token: "old-token", pid: 100 };
      const staleFreshEp = { port: 55774, token: "stale-token", pid: 101 };
      endpointRaw = JSON.stringify(staleFreshEp);

      for (const secondMode of ["502", "504", "503-html", "throw"] as const) {
        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes(":55773")) return textResponse(502, "Bad Gateway");
          if (secondMode === "502") return textResponse(502, "Bad Gateway");
          if (secondMode === "504") return textResponse(504, "Gateway Timeout");
          if (secondMode === "503-html") return textResponse(503, "Service Unavailable");
          throw new Error("ECONNREFUSED");
        }) as typeof fetch;

        const res = await requestBotJson(oldEp, "GET", "/v1/orca/board?closed_limit=5");
        expect(res).toEqual({
          ok: false,
          ep: null,
          data: null,
          unreachable: true,
          error: DAEMON_UNREACHABLE_ERROR,
        });
        expect(res.error).not.toContain("HTTP 502");
      }
      expect(execCalls).toHaveLength(0);
    });

    it("does not clear ep or autostart on JSON 503 from herdr-botd", async () => {
      const ep = { port: 55888, token: "live-token", pid: 200 };
      endpointRaw = JSON.stringify(ep);
      globalThis.fetch = (async () => jsonResponse(503, { ok: false, error: "threads_unavailable" })) as typeof fetch;

      const res = await openThreadTerminal(ep, { chat_id: "default" });
      expect(res).toEqual({
        ok: false,
        ep,
        data: { ok: false, error: "threads_unavailable" },
        unreachable: false,
        error: "threads_unavailable",
      });
      expect(execCalls).toHaveLength(0);
    });

    it("auto-starts daemon on openThreadTerminal and postSelectModel, then retries once", async () => {
      const staleEp = { port: 55773, token: "stale-token", pid: 100 };
      const freshEp = { port: 56100, token: "fresh-token", pid: 300 };
      endpointRaw = JSON.stringify(staleEp);

      execHandler = async () => {
        endpointRaw = JSON.stringify(freshEp);
        return { code: 0, stdout: JSON.stringify({ ok: true, port: 56100 }), stderr: "" };
      };

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes(":55773")) return textResponse(502, "Bad Gateway");
        if (url.endsWith("/v1/threads/open")) return jsonResponse(200, { ok: true, terminal_id: "t9" });
        return jsonResponse(200, { ok: true, active: { provider: "claude", model: "opus" } });
      }) as typeof fetch;

      const openRes = await openThreadTerminal(staleEp, { chat_id: "default" });
      expect(openRes.ok).toBe(true);
      expect(openRes.ep).toEqual(freshEp);
      expect(openRes.data).toEqual({ ok: true, terminal_id: "t9" });
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]).toEqual({
        cmd: "/Users/test/.local/bin/hc-bot",
        args: ["daemon", "start"],
        opts: { timeout: 12000 },
      });

      // Simulate missing endpoint.json on postSelectModel
      endpointRaw = null;
      const selectRes = await postSelectModel(null, "claude", "opus");
      expect(selectRes.ok).toBe(true);
      expect(selectRes.ep).toEqual(freshEp);
      expect(execCalls).toHaveLength(2);
    });

    it("keeps fetchOrcaBoard and fetchModels passive by default, and autostart only when explicitly opted in", async () => {
      const staleEp = { port: 55773, token: "stale-token", pid: 100 };
      const freshEp = { port: 56101, token: "fresh-token", pid: 301 };
      endpointRaw = JSON.stringify(staleEp);

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes(":55773")) return textResponse(502, "Bad Gateway");
        return jsonResponse(200, { ok: true, active: { provider: "auto", model: "" } });
      }) as typeof fetch;

      execHandler = async () => {
        endpointRaw = JSON.stringify(freshEp);
        return { code: 0, stdout: "", stderr: "" };
      };

      const passiveBoard = await fetchOrcaBoard(staleEp, 5);
      const passiveModels = await fetchModels(staleEp);
      expect(passiveBoard.unreachable).toBe(true);
      expect(passiveModels.unreachable).toBe(true);
      expect(execCalls).toHaveLength(0);

      const forcedBoard = await fetchOrcaBoard(staleEp, 5, { autoStart: true, forceAutoStart: true });
      expect(forcedBoard.ok).toBe(true);
      expect(forcedBoard.ep).toEqual(freshEp);
      expect(execCalls).toHaveLength(1);
    });
  });

  describe("ensureDaemonRunning single-flight, lease, ownership, and cooldown", () => {
    it("short-circuits when herdr checking() is true without side effects", async () => {
      isChecking = true;
      const res = await ensureDaemonRunning({ force: true });
      expect(res).toEqual({ ok: false, ep: null, error: "checking" });
      expect(execCalls).toHaveLength(0);
      expect(sharedStore.has(DAEMON_AUTOSTART_KEY)).toBe(false);
    });

    it("deduplicates concurrent calls across same view and cross-view shared lease", async () => {
      const staleEp = { port: 55773, token: "stale", pid: 10 };
      const newEp = { port: 56200, token: "fresh", pid: 20 };
      endpointRaw = JSON.stringify(staleEp);

      let releaseExec!: () => void;
      execHandler = () =>
        new Promise((resolve) => {
          releaseExec = () => {
            endpointRaw = JSON.stringify(newEp);
            resolve({ code: 0, stdout: "", stderr: "" });
          };
        });

      const first = ensureDaemonRunning({ staleEndpoint: staleEp });
      const second = ensureDaemonRunning({ staleEndpoint: staleEp });
      expect(execCalls).toHaveLength(1);
      expect(readDaemonAutostartState().starting).toBe(true);

      releaseExec();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toEqual({ ok: true, ep: newEp, error: null });
      expect(r2).toEqual({ ok: true, ep: newEp, error: null });
      expect(readDaemonAutostartState().starting).toBe(false);
    });

    it("waits on a foreign view's unexpired shared lease without calling exec and resolves when lease completes", async () => {
      const staleEp = { port: 55773, token: "stale", pid: 10 };
      const newEp = { port: 56201, token: "fresh", pid: 21 };
      endpointRaw = JSON.stringify(staleEp);

      let clock = 10_000;
      sharedStore.set(DAEMON_AUTOSTART_KEY, {
        ownerId: "other-view-owner",
        starting: true,
        startedAt: clock,
        expiresAt: clock + 15_000,
        lastFailedAt: 0,
        lastSucceededAt: 0,
        lastError: null,
      });

      let polls = 0;
      const res = await ensureDaemonRunning({
        staleEndpoint: staleEp,
        now: () => clock,
        pollMs: 10,
        sleep: async () => {
          polls += 1;
          clock += 50;
          if (polls === 2) {
            endpointRaw = JSON.stringify(newEp);
            sharedStore.set(DAEMON_AUTOSTART_KEY, {
              ownerId: "other-view-owner",
              starting: false,
              startedAt: 10_000,
              expiresAt: 0,
              lastFailedAt: 0,
              lastSucceededAt: clock,
              lastError: null,
            });
          }
        },
      });

      expect(execCalls).toHaveLength(0);
      expect(res).toEqual({ ok: true, ep: newEp, error: null });
    });

    it("returns failure to a follower if the foreign lease owner fails instead of returning stale endpoint.json", async () => {
      const staleEp = { port: 55773, token: "stale", pid: 10 };
      endpointRaw = JSON.stringify(staleEp);

      let clock = 20_000;
      sharedStore.set(DAEMON_AUTOSTART_KEY, {
        ownerId: "other-view-owner",
        starting: true,
        startedAt: clock,
        expiresAt: clock + 15_000,
        lastFailedAt: 0,
        lastSucceededAt: 0,
        lastError: null,
      });

      const res = await ensureDaemonRunning({
        staleEndpoint: staleEp,
        now: () => clock,
        pollMs: 10,
        sleep: async () => {
          clock += 100;
          sharedStore.set(DAEMON_AUTOSTART_KEY, {
            ownerId: "other-view-owner",
            starting: false,
            startedAt: 20_000,
            expiresAt: 0,
            lastFailedAt: clock,
            lastSucceededAt: 0,
            lastError: "spawn failed",
          });
        },
      });

      expect(execCalls).toHaveLength(0);
      expect(res).toEqual({ ok: false, ep: null, error: "spawn failed" });
    });

    it("recovers expired leases and guarantees only the current owner releases its own lease", async () => {
      let clock = 100_000;
      const newEp = { port: 56300, token: "owner2-token", pid: 300 };

      let finishOwner1!: () => void;
      let finishOwner2!: () => void;
      let callCount = 0;

      execHandler = () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            finishOwner1 = () => resolve({ code: 1, stdout: "", stderr: "hung owner1" });
          });
        }
        return new Promise((resolve) => {
          finishOwner2 = () => {
            endpointRaw = JSON.stringify(newEp);
            resolve({ code: 0, stdout: "", stderr: "" });
          };
        });
      };

      const owner1Promise = ensureDaemonRunning({ now: () => clock, leaseMs: 15_000 });
      const owner1Id = readDaemonAutostartState().ownerId;
      expect(owner1Id).toBeTruthy();

      // Advance past owner1's 15s lease expiry; owner2 takes over.
      clock += 16_000;
      const owner2Promise = ensureDaemonRunning({ now: () => clock, leaseMs: 15_000 });
      const owner2Id = readDaemonAutostartState().ownerId;
      expect(owner2Id).toBeTruthy();
      expect(owner2Id).not.toBe(owner1Id);
      expect(execCalls).toHaveLength(2);

      // Owner1 finishes late and fails; must NOT release or overwrite owner2's active lease.
      finishOwner1();
      const r1 = await owner1Promise;
      expect(r1.ok).toBe(false);
      const midState = readDaemonAutostartState();
      expect(midState.ownerId).toBe(owner2Id);
      expect(midState.starting).toBe(true);
      expect(midState.expiresAt).toBe(clock + 15_000);

      // Owner2 completes and cleanly releases its own lease.
      clock += 500;
      finishOwner2();
      const r2 = await owner2Promise;
      expect(r2).toEqual({ ok: true, ep: newEp, error: null });
      const finalState = readDaemonAutostartState();
      expect(finalState.ownerId).toBe(owner2Id);
      expect(finalState.starting).toBe(false);
      expect(finalState.expiresAt).toBe(0);
    });

    it("enforces 15s cooldown after failure unless force: true is passed", async () => {
      let clock = 50_000;
      const newEp = { port: 56400, token: "forced-token", pid: 400 };
      execHandler = async () => ({ code: 1, stdout: "", stderr: "daemon failed" });

      const first = await ensureDaemonRunning({ now: () => clock });
      expect(first.ok).toBe(false);
      expect(execCalls).toHaveLength(1);

      clock += 5_000;
      const cooled = await ensureDaemonRunning({ now: () => clock });
      expect(cooled).toEqual({ ok: false, ep: null, cooldown: true, error: DAEMON_UNREACHABLE_ERROR });
      expect(execCalls).toHaveLength(1);

      execHandler = async () => {
        endpointRaw = JSON.stringify(newEp);
        return { code: 0, stdout: "", stderr: "" };
      };
      const forced = await ensureDaemonRunning({ force: true, now: () => clock });
      expect(forced).toEqual({ ok: true, ep: newEp, error: null });
      expect(execCalls).toHaveLength(2);
    });
  });

  describe("clearDaemonErrorsInThreadMeta", () => {
    it("clears daemon-kind and legacy daemon offline errors while preserving business errors", () => {
      sharedStore.set(THREAD_META_KEY, {
        "chat-daemon-kind": { status: "failed", error: "custom daemon boot failure", errorKind: "daemon", updatedAt: 1 },
        "chat-legacy-502": { status: "failed", error: "HTTP 502", updatedAt: 1 },
        "chat-legacy-503": { status: "failed", error: "HTTP 503", updatedAt: 1 },
        "chat-legacy-504": { status: "failed", error: "HTTP 504", updatedAt: 1 },
        "chat-legacy-offline": { status: "failed", error: "herdr-botd 离线或端口不可达", updatedAt: 1 },
        "chat-legacy-not-started": { status: "failed", error: "herdr-botd 未启动", updatedAt: 1 },
        "chat-legacy-conn": { status: "failed", error: "herdr-botd 连接失败", updatedAt: 1 },
        "chat-business-thread": { status: "failed", error: "Claude CLI 未安装", errorKind: "thread", updatedAt: 1 },
        "chat-business-503": { status: "failed", error: "upstream HTTP 503", errorKind: "thread", updatedAt: 1 },
        "chat-business-legacy": { status: "failed", error: "invalid model selected", updatedAt: 1 },
      });

      const changed = clearDaemonErrorsInThreadMeta();
      expect(changed).toBe(true);

      const meta = readThreadMetaMap() as Record<string, Record<string, unknown>>;
      for (const id of [
        "chat-daemon-kind",
        "chat-legacy-502",
        "chat-legacy-503",
        "chat-legacy-504",
        "chat-legacy-offline",
        "chat-legacy-not-started",
        "chat-legacy-conn",
      ]) {
        expect(meta[id]?.error).toBeNull();
        expect(meta[id]?.errorKind).toBeUndefined();
        expect(meta[id]?.status).toBe("stopped");
      }

      expect(meta["chat-business-thread"]).toMatchObject({ status: "failed", error: "Claude CLI 未安装", errorKind: "thread" });
      expect(meta["chat-business-503"]).toMatchObject({ status: "failed", error: "upstream HTTP 503", errorKind: "thread" });
      expect(meta["chat-business-legacy"]).toMatchObject({ status: "failed", error: "invalid model selected" });

      // Idempotent on second run
      expect(clearDaemonErrorsInThreadMeta()).toBe(false);
    });
  });

  describe("launcher-view status presentation", () => {
    it("displays daemon starting status from shared autostart state", () => {
      const now = 10_000;
      sharedStore.set(DAEMON_AUTOSTART_KEY, {
        ownerId: "view-1",
        starting: true,
        startedAt: now,
        expiresAt: now + 15_000,
        lastFailedAt: 0,
        lastSucceededAt: 0,
        lastError: null,
      });

      const info = describeLauncherStatus(
        { connectionState: "disconnected", runtime: { status: "failed", isLive: false, error: "HTTP 502", errorKind: null } },
        now + 100,
      );
      expect(info.daemonStarting).toBe(true);
      expect(info.badge).toBe(DAEMON_STARTING_BADGE);
      expect(info.noticeKind).toBe("daemon_starting");
      expect(info.noticeBody).toBe(DAEMON_STARTING_HINT);
    });

    it("hides raw HTTP 502 / daemon errors behind clear offline guidance", () => {
      const info = describeLauncherStatus({
        connectionState: "connected",
        runtime: { status: "failed", isLive: false, error: "HTTP 502", errorKind: null },
      });
      expect(info.noticeKind).toBe("daemon_offline");
      expect(info.noticeBody).toBe(DAEMON_OFFLINE_HINT);
      expect(info.noticeBody).not.toContain("HTTP 502");
    });

    it("keeps real thread business errors visible", () => {
      const info = describeLauncherStatus({
        connectionState: "connected",
        runtime: { status: "failed", isLive: false, error: "Claude CLI 未安装", errorKind: "thread" },
      });
      expect(info.noticeKind).toBe("thread_error");
      expect(info.noticeTitle).toBe("无法打开终端会话");
      expect(info.noticeBody).toBe("Claude CLI 未安装");
    });
  });

  describe("BotChatView startup autostart", () => {
    function createFakeCx() {
      const tasks: Promise<unknown>[] = [];
      const timers: Array<{ ms: number; handler: (taskCx: FakeCx) => void }> = [];
      let spawned = 0;
      const cx: FakeCx = {
        focus_handle: () => ({ focus() {}, release() {} }),
        notify() {},
        sleep: async () => {},
        spawn(body) {
          // The first spawn in BotChatView.init() is the infinite nextCommand() loop.
          if (spawned++ === 0) return;
          tasks.push(Promise.resolve(body(cx)));
        },
        timer: {
          after() {},
          every(ms, handler) {
            timers.push({ ms, handler });
          },
        },
      };
      return { cx, tasks, timers };
    }

    it("auto-starts daemon once when sidebar and launcher init concurrently, while timers stay passive", async () => {
      const freshEp = { port: 56500, token: "boot-token", pid: 500 };
      let releaseExec!: () => void;
      execHandler = () =>
        new Promise((resolve) => {
          releaseExec = () => {
            endpointRaw = JSON.stringify(freshEp);
            resolve({ code: 0, stdout: JSON.stringify({ ok: true, port: 56500 }), stderr: "" });
          };
        });

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/v1/orca/board")) return jsonResponse(200, { ok: true, bots: [] });
        return jsonResponse(200, { ok: true, active: { provider: "auto", model: "" } });
      }) as typeof fetch;

      const sidebarCx = createFakeCx();
      const launcherCx = createFakeCx();
      currentProps = { role: "sidebar" };
      const sidebar = new BotChatView();
      sidebar.init({}, sidebarCx.cx);
      currentProps = { role: "launcher" };
      const launcher = new BotChatView();
      launcher.init({}, launcherCx.cx);

      await Promise.resolve();
      await Promise.resolve();
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]).toEqual({
        cmd: "/Users/test/.local/bin/hc-bot",
        args: ["daemon", "start"],
        opts: { timeout: 12000 },
      });

      releaseExec();
      await Promise.all([...sidebarCx.tasks, ...launcherCx.tasks]);
      expect(sidebar.connectionState).toBe("connected");
      expect(launcher.connectionState).toBe("connected");
      expect(runCalls.some((c) => c.cmd === "bot-chat.refresh_board")).toBe(true);

      // Simulate daemon stopped later; periodic 5s poll must NOT restart it.
      endpointRaw = null;
      execCalls.length = 0;
      const sidebarPoll = sidebarCx.timers.find((t) => t.ms === 5000);
      const launcherPoll = launcherCx.timers.find((t) => t.ms === 5000);
      expect(sidebarPoll).toBeTruthy();
      expect(launcherPoll).toBeTruthy();
      sidebarPoll!.handler(sidebarCx.cx);
      launcherPoll!.handler(launcherCx.cx);
      await Promise.all([...sidebarCx.tasks, ...launcherCx.tasks]);
      expect(execCalls).toHaveLength(0);
    });

    it("does not auto-start daemon for tabs/inspector init or when checking() is true", async () => {
      const tabsCx = createFakeCx();
      const inspectorCx = createFakeCx();
      currentProps = { role: "tabs" };
      new BotChatView().init({}, tabsCx.cx);
      currentProps = { role: "inspector" };
      new BotChatView().init({}, inspectorCx.cx);
      await Promise.all([...tabsCx.tasks, ...inspectorCx.tasks]);
      expect(execCalls).toHaveLength(0);

      isChecking = true;
      const checkCx = createFakeCx();
      currentProps = { role: "sidebar" };
      const view = new BotChatView();
      view.init({}, checkCx.cx);
      expect(view.connectionState).toBe("checking");
      expect(checkCx.tasks).toHaveLength(0);
      expect(execCalls).toHaveLength(0);
    });
  });
});
}
