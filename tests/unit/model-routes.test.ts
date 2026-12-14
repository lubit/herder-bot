import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ChatEventRecord } from "../../src/chat/contracts.ts";
import type { ModelCatalog } from "../../src/chat/model-providers.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { ScopedBotTokens } from "../../src/core/bot-context.ts";
import { loadConfig, readBotSettings, type ModelSelection } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import type { EffectiveEffort } from "../../src/core/model-effort.ts";
import { BotRuntimeManager } from "../../src/daemon/bot-runtime-manager.ts";

describe("model routes", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function start(extraMainSettings = "", override?: string) {
    const root = mkdtempSync(join(tmpdir(), "herdr-model-routes-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const env = {
      HOME: root, PATH: root, HERDR_APP_HOME: join(root, "herdr-app"),
      HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"), HERDR_BOT_MODEL: override,
    };
    const main = loadConfig(env);
    const qaDir = join(main.configDir, "bots", "qa");
    mkdirSync(qaDir);
    writeFileSync(join(qaDir, "bot.toml"), '[model]\nprovider = "gemini"\nmodel = "qa-model"\neffort = "low"\n');
    const mainSource = 'allow_shell_launcher = false\n[model] # keep this comment\nprovider = "codex"\nmodel = "o3"\n'
      + 'effort = "medium"\n[model.by_agent]\nagy = "neon"\n' + extraMainSettings;
    const mainPath = join(main.botDir, "bot.toml");
    writeFileSync(mainPath, mainSource);
    const db = openDatabase(main.dbPath);
    cleanups.push(() => db.close());
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    const runtimes = new BotRuntimeManager({ db, store, hub, env, baseConfig: main });
    cleanups.push(async () => { await runtimes.closeAll(); await hub.stopAll(); });
    const botTokens = new ScopedBotTokens();
    const server = new ChatServer({
      db, store, hub, localAdapter, runtimes, botTokens, endpointPath: join(main.stateDir, "endpoint.json"),
    });
    cleanups.push(() => server.stop());
    const { port, token } = await server.start();
    const request = (path: string, body?: unknown, bearer = token) => fetch("http://127.0.0.1:" + port + path, {
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const select = async (input: unknown) => {
      const response = await request("/v1/models/select", input);
      expect(response.status).toBe(200);
      return await response.json() as { readonly active: ModelSelection; readonly effective_effort: EffectiveEffort };
    };
    const catalog = async (scope = "") => {
      const response = await request("/v1/models" + scope);
      expect(response.status).toBe(200);
      return await response.json() as ModelCatalog;
    };
    const seedThread = (chatId: string, botId: "main" | "qa", status: "running" | "stopped") => {
      store.ensureChat({ chat_id: chatId, bot_id: botId });
      const { provider, model, effort } = runtimes.get(botId).providers.catalog().active;
      db.run("INSERT INTO bot_thread_sessions (chat_id, bot_id, provider, model, effort, native_session_id, status, created_at, updated_at)"
        + " VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)", chatId, botId, provider, model, effort, chatId, status);
    };
    const rows = () => db.query("SELECT chat_id, bot_id, provider, model, effort FROM bot_thread_sessions ORDER BY chat_id").all();
    return { db, store, localAdapter, botTokens, main, mainPath, mainSource, qaDir, request, select, catalog, seedThread, rows };
  }

  it("patches each dimension, normalizes the legacy alias and restores the target agent's model", async () => {
    const { main, request, select, catalog } = await start();
    const changed = await select({ patch: { effort: "max" } });
    expect(changed.active).toEqual({ provider: "codex", model: "o3", effort: "max" });
    expect(changed.effective_effort.applied).toBe("xhigh");
    expect(changed.effective_effort.note).toContain("max 降为 xhigh");
    expect((await select({ patch: { model: "custom-codex" } })).active)
      .toEqual({ provider: "codex", model: "custom-codex", effort: "max" });
    expect((await select({ provider: "antigravity" })).active).toEqual({ provider: "agy", model: "neon", effort: "max" });
    expect((await select({ patch: { provider: "codex" } })).active)
      .toEqual({ provider: "codex", model: "custom-codex", effort: "max" });
    expect(readBotSettings(main.botDir).model.by_agent).toEqual({ codex: "custom-codex", agy: "neon" });

    const snapshot = (await catalog()).active;
    for (const body of [{}, { patch: {} }, { patch: { effort: "extreme" } }, { patch: { model: "m" }, provider: "agy" }]) {
      expect((await request("/v1/models/select", body)).status).toBe(400);
    }
    expect((await catalog()).active).toEqual(snapshot);
  });

  it("keeps the active provider and model when a main Bot uses HERDR_BOT_MODEL", async () => {
    const { select, catalog } = await start("", "agy");
    expect((await catalog()).active).toEqual({ provider: "agy", model: "neon", effort: "medium" });
    expect((await select({ patch: { effort: "low" } })).active).toEqual({ provider: "agy", model: "neon", effort: "low" });
  });

  it("reports the effort of auto's actual engine", async () => {
    const { select, catalog } = await start('[gateway]\nbase_url = "http://127.0.0.1:12345/v1"\n');
    const result = await select({ patch: { provider: "auto", effort: "max" } });
    expect(result.active).toEqual({ provider: "auto", model: "", effort: "max" });
    expect(result.effective_effort.applied).toBe("high");
    expect(result.effective_effort.note).toContain("gateway");
    expect(result.effective_effort).toEqual((await catalog()).effective_effort);
  });

  it("uses the registry's effort when the gateway disables it", async () => {
    const { select, catalog } = await start('[gateway]\nbase_url = "http://127.0.0.1:12345/v1"\neffort_mode = "off"\n');
    const result = await select({ patch: { provider: "gateway", effort: "high" } });
    expect(result.active.effort).toBe("high");
    expect(result.effective_effort).toEqual({
      requested: "high", applied: "", supported: false, note: "网关已关闭推理强度设置，使用引擎默认值",
    });
    expect(result.effective_effort).toEqual((await catalog()).effective_effort);
  });

  it("limits both routes to humans and applies selections only to the chat's owning Bot", async () => {
    const { store, localAdapter, botTokens, mainPath, mainSource, qaDir, request, select, catalog, seedThread, rows } = await start();
    seedThread("main:peer", "main", "running");
    seedThread("qa:home", "qa", "running");
    seedThread("qa:peer", "qa", "running");
    seedThread("qa:stopped", "qa", "stopped");
    const notices: ChatEventRecord[] = [];
    localAdapter.subscribe(({ event }) => notices.push(event));
    const token = botTokens.issue({ botId: "qa", chatId: "qa:home", turnId: "bot-turn", turnKind: "user" });
    const patch = { patch: { effort: "max" }, source_chat_id: "qa:home" };
    expect((await request("/v1/models?bot_id=qa", undefined, token)).status).toBe(403);
    expect((await request("/v1/models/select", patch, token)).status).toBe(403);
    expect((await request("/v1/models?bot_id=main&source_chat_id=qa:home")).status).toBe(409);
    expect((await request("/v1/models/select", { ...patch, bot_id: "main" })).status).toBe(409);
    expect((await request("/v1/models/select", { patch: patch.patch, bot_id: "unknown" })).status).toBe(404);
    expect((await catalog("?bot_id=qa")).active.effort).toBe("low");
    expect(notices).toEqual([]);

    const active = { provider: "gemini", model: "qa-model", effort: "max" } as const;
    const response = await select(patch);
    expect(response.active).toEqual(active);
    expect(response.effective_effort.note).toContain("Gemini CLI 不支持");
    expect(response.effective_effort.applied).toBe("");
    expect((await catalog("?source_chat_id=qa:home")).active).toEqual(active);
    expect(readBotSettings(qaDir).model.by_agent).toEqual({ gemini: "qa-model" });
    expect(readFileSync(mainPath, "utf8")).toBe(mainSource);
    expect(rows()).toEqual([
      { chat_id: "main:peer", bot_id: "main", provider: "codex", model: "o3", effort: "medium" },
      ...["qa:home", "qa:peer", "qa:stopped"].map((chat_id) => ({ chat_id, bot_id: "qa", ...active })),
    ]);
    expect(notices.map(({ chat_id, kind, payload }) => ({ chat_id, kind, payload }))).toEqual([{
      chat_id: "qa:peer", kind: "system_notice",
      payload: { text: "已切换引擎为 gemini · qa-model · max", bot_id: "qa", ...active },
    }]);
    expect(store.listEventsAfter(undefined, 0)).toEqual(notices);
  });

  it("restores config, active model and thread rows when a notice fails to persist, then permits retry", async () => {
    const { db, store, localAdapter, mainPath, mainSource, request, select, catalog, seedThread, rows } = await start();
    seedThread("first", "main", "running");
    seedThread("second", "main", "running");
    const previous = (await catalog()).active;
    const previousRows = rows();
    const notices: ChatEventRecord[] = [];
    localAdapter.subscribe(({ event }) => notices.push(event));
    db.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON chat_events WHEN NEW.kind = 'system_notice' AND NEW.chat_id = 'second'"
      + " BEGIN SELECT RAISE(ABORT, 'notice write failed'); END");
    const patch = { patch: { provider: "agy", model: "temporary", effort: "max" } };
    const failed = await request("/v1/models/select", patch);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ ok: false, error: "model_sync_failed" });
    expect(readFileSync(mainPath, "utf8")).toBe(mainSource);
    expect((await catalog()).active).toEqual(previous);
    expect(rows()).toEqual(previousRows);
    expect(store.listEventsAfter(undefined, 0)).toEqual([]);
    expect(notices).toEqual([]);

    db.exec("DROP TRIGGER fail_notice");
    expect((await select({ patch: { provider: "agy" } })).active).toEqual({ provider: "agy", model: "neon", effort: "medium" });
    expect(notices.map(({ chat_id }) => chat_id).sort()).toEqual(["first", "second"]);
  });
});
