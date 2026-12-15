import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ModelStreamRequest } from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { runBotTui, type TuiOptions } from "../../src/chat/tui.ts";
import { loadConfig, readBotSettings, type BotConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";

async function waitFor(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 2_500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + description);
    await Bun.sleep(5);
  }
}

describe("TUI agent, model and reasoning effort", () => {
  let root: string;
  let config: BotConfig;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "herdr-tui-model-"));
    env = {
      HOME: root, PATH: root, HERDR_APP_HOME: join(root, "herdr-app"),
      HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"),
    };
    config = loadConfig(env);
    writeFileSync(join(config.botDir, "bot.toml"), 'allow_shell_launcher = false\n[model]\nprovider = "deterministic"\nmodel = "disk-model"\n');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function terminal(input: Readable, options: TuiOptions = {}) {
    let captured = "";
    const output = new Writable({ write(data, _, done) { captured += data.toString(); done(); } });
    return {
      done: runBotTui({ env, cwd: root, repoSlug: "repo", terminal: false, input, output, ...options }),
      text: () => stripVTControlCharacters(captured),
    };
  }

  function commands(lines: readonly string[], options?: TuiOptions) {
    return terminal(Readable.from([lines.join("\n") + "\n"]), options);
  }

  function seedQa() {
    const botDir = join(config.configDir, "bots", "qa");
    mkdirSync(botDir);
    writeFileSync(join(botDir, "bot.toml"), '[model]\nprovider = "codex"\nmodel = "o3"\n'
      + 'effort = "medium"\n[model.by_agent]\nagy = "neon"\n');
    return botDir;
  }

  it("shows launch sources and targets, supported levels and unintegrated Herdr agents", async () => {
    const herdrDir = env.HERDR_APP_HOME!;
    mkdirSync(herdrDir);
    writeFileSync(join(herdrDir, "shared.json"), JSON.stringify({
      "new-menu.agents": { "": [{ key: "opencode", name: "OpenCode", installed: true, run: ["opencode"] }] },
    }));
    writeFileSync(join(herdrDir, "programs.json"), JSON.stringify({
      programs: { gemini: { name: "Gemini Program", run: ["/local/agents/gemini"] } },
    }));
    writeFileSync(join(config.botDir, "bot.toml"), 'allow_shell_launcher = false\n[model]\nprovider = "codex"\n'
      + 'model = "work-model"\neffort = "max"\n[agents.codex]\nargv = ["/local/agents/codex-wrapper", "--local"]\n');
    const session = commands(["/model", "/exit"]);
    expect((await session.done).usedDaemon).toBe(false);
    for (const line of [
      "Agent codex · bot-config → /local/agents/codex-wrapper --local", "Model work-model",
      "Effort max · 生效 xhigh（codex 的推理强度由 max 降为 xhigh）", "推理强度 low, medium, high, xhigh",
      "Gemini Program · herdr-program → /local/agents/gemini", "Herdr 已配置，暂未接入", "opencode [ready] OpenCode · herdr-menu",
    ]) expect(session.text()).toContain(line);
  });

  it("changes each dimension offline, keeps saved models per agent and resets the active selection", async () => {
    const qaDir = seedQa();
    const mainPath = join(config.botDir, "bot.toml");
    const mainSource = readFileSync(mainPath, "utf8");
    const session = commands([
      "/agent antigravity", "/model model neon-local", "/effort max", "/model agent codex", "/agent agy", "/exit",
    ], { chatId: "qa:home" });
    expect((await session.done).usedDaemon).toBe(false);
    for (const line of ["agy · neon · medium", "agy · neon-local · medium", "agy · neon-local · max", "codex · o3 · max"])
      expect(session.text()).toContain("已切换引擎为 " + line);
    const { provider, model, effort, by_agent } = readBotSettings(qaDir).model;
    expect({ provider, model, effort, by_agent }).toEqual({
      provider: "agy", model: "neon-local", effort: "max", by_agent: { agy: "neon-local", codex: "o3" },
    });

    const reset = commands(["/model reset", "/model", "/exit"], { chatId: "qa:home" });
    expect((await reset.done).usedDaemon).toBe(false);
    expect(reset.text()).toContain("Agent auto\nModel 引擎默认\nEffort 引擎默认");
    const current = readBotSettings(qaDir).model;
    expect([current.provider, current.model, current.effort]).toEqual(["auto", "", ""]);
    expect(current.by_agent).toEqual({ auto: "", agy: "neon-local", codex: "o3" });
    expect(readFileSync(mainPath, "utf8")).toBe(mainSource);
  });

  it("preserves the active engine and its model on an offline effort-only patch", async () => {
    const path = join(config.botDir, "bot.toml");
    writeFileSync(path, readFileSync(path, "utf8") + '\n[model.by_agent]\nagy = "neon"\n');
    const session = commands(["/effort max", "/exit"], { env: { ...env, HERDR_BOT_MODEL: "agy" } });
    expect((await session.done).usedDaemon).toBe(false);
    expect(session.text()).toContain("已切换引擎为 agy · neon · max");
    const { provider, model, effort, by_agent } = readBotSettings(config.botDir).model;
    expect({ provider, model, effort, by_agent }).toEqual({
      provider: "agy", model: "neon", effort: "max", by_agent: { agy: "neon", deterministic: "disk-model" },
    });
  });

  it("accepts legacy selections and only treats a separate valid third token as effort", async () => {
    const qaDir = seedQa();
    const session = commands([
      "/model codex legacy max", "/model agy", "/model antigravity models/legacy experimental",
      "/model set -", "/model effort auto", "/model", "/exit",
    ], { chatId: "qa:home" });
    await session.done;
    expect(session.text()).toContain("已切换引擎为 codex · legacy · max");
    expect(session.text()).toContain("已切换引擎为 agy · max\n");
    expect(session.text()).toContain("已切换引擎为 agy · models/legacy experimental · max");
    expect(session.text()).toContain("Agent agy\nModel 引擎默认\nEffort 引擎默认");
    const { provider, model, effort, by_agent } = readBotSettings(qaDir).model;
    expect({ provider, model, effort, by_agent }).toEqual({ provider: "agy", model: "", effort: "", by_agent: { agy: "", codex: "legacy" } });
  });

  it("submits an effort-only patch to the owning daemon Bot and renders the daemon's effective effort", async () => {
    const qaDir = seedQa();
    const qaPath = join(qaDir, "bot.toml");
    const qaSource = readFileSync(qaPath, "utf8");
    writeFileSync(join(config.stateDir, "endpoint.json"), JSON.stringify({
      port: 43210, token: "model-tui-test-token", pid: process.pid, generation: 1,
    }));
    const selections: unknown[] = [];
    const fetchImpl = (async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/v1/health") return Response.json({ ok: true, pid: process.pid, generation: 1 });
      if (pathname === "/v1/models/select") {
        selections.push(JSON.parse(String(init?.body)));
        return Response.json({
          ok: true, bot_id: "qa", active: { provider: "gateway", model: "daemon-model", effort: "high" },
          effective_effort: { requested: "high", applied: "", supported: false, note: "网关已关闭推理强度设置，使用引擎默认值" },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const session = commands(["/effort high", "/exit"], { chatId: "qa:home", fetchImpl });
    expect((await session.done).usedDaemon).toBe(true);
    expect(selections).toEqual([{ bot_id: "qa", source_chat_id: "qa:home", patch: { effort: "high" } }]);
    expect(session.text()).toContain("gateway · daemon-model · high（网关已关闭推理强度设置，使用引擎默认值）");
    expect(readFileSync(qaPath, "utf8")).toBe(qaSource);
  });

  it("syncs reasoning effort from auth_ok, system_notice and subscribed over WebSocket", async () => {
    const db = openDatabase(config.dbPath);
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    const seen: ModelStreamRequest[] = [];
    const brain = new BrainEngine({ store, hub, modelProvider: {
      id: "deterministic", async *stream(req) { seen.push(req); yield { kind: "delta", text: "daemon reply" }; },
    } });
    const server = new ChatServer({
      db, store, hub, localAdapter, brain, botDir: config.botDir, endpointPath: join(config.stateDir, "endpoint.json"),
    });
    const frames: Array<{ type: string; chat_id?: string }> = [];
    let socketClosed = false;
    class ObservedSocket extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data))));
        this.addEventListener("close", () => { socketClosed = true; });
      }
    }

    await server.start();
    brain.providers.select({ provider: "deterministic", model: "auth-model", effort: "low" });
    const input = new PassThrough();
    const session = terminal(input, { terminal: true, webSocketImpl: ObservedSocket, turnTimeoutMs: 2_000 });
    try {
      await waitFor(() => session.text().includes("you> "), "initial prompt");
      expect(session.text()).toContain("deterministic · auth-model · low");

      const event = store.appendEvent({ chat_id: "default", kind: "system_notice", payload: {
        text: "Selection from another terminal", provider: "deterministic", model: "notice-model", effort: "xhigh",
      } });
      await hub.deliver({ channel: localAdapter.id, chat_id: event.chat_id, event });
      await waitFor(() => session.text().includes("Selection from another terminal"), "selection notice");
      input.write("use selection from notice\n");
      await waitFor(() => session.text().includes("daemon reply"), "daemon reply");
      expect(seen.map(({ model, effort }) => [model, effort])).toEqual([["notice-model", "xhigh"]]);

      input.write("/effort high\n");
      await waitFor(() => session.text().includes("已切换引擎为 deterministic · auth-model · high"), "online model patch");
      expect(readBotSettings(config.botDir).model.effort).toBe("high");

      brain.providers.select({ provider: "deterministic", model: "subscribed-model", effort: "max" });
      input.write("/new next\n");
      const chatId = "main:next";
      await waitFor(() => frames.some((frame) => frame.type === "subscribed" && frame.chat_id === chatId), "subscription frame");
      await server.stop();
      await waitFor(() => socketClosed, "socket close");
      input.end("use last synced selection offline\n/exit\n");
      expect((await session.done).turnsExecuted).toBe(2);
      const echo = store.listEventsAfter(chatId, 0).find(({ kind }) => kind === "user_msg");
      expect([echo?.payload.requested_provider, echo?.payload.requested_model, echo?.payload.requested_effort])
        .toEqual(["deterministic", "subscribed-model", "max"]);
    } finally {
      if (!input.writableEnded) input.end("/exit\n");
      await session.done;
      await server.stop();
      await hub.stopAll();
      db.close();
    }
  });
});
