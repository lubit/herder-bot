import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SendChatRequestSchema, WsClientMessageSchema } from "../../src/chat/contracts.ts";
import {
  gatewayConfigSchema, mergeModelSelectionPatch, modelConfigSchema, ModelProviderIdSchema,
  ModelSelectionPatchSchema, ModelSelectionSchema, normalizeProviderId, readBotSettings, resolveGatewayConfig,
  writeModelSelection, type ModelProviderId,
} from "../../src/core/config.ts";
import { migrateDatabase } from "../../src/core/migrate.ts";
import {
  formatEffortSummary, ModelEffortSchema, normalizeEffortInput, PROVIDER_EFFORT_CAPABILITIES,
  resolveEffectiveEffort, type ModelEffort,
} from "../../src/core/model-effort.ts";

const levels = ["", "low", "medium", "high", "xhigh", "max"] as const;

test("normalizes effort input and validates both chat transports", () => {
  expect(ModelEffortSchema.options).toEqual(levels);
  for (const effort of levels) expect(normalizeEffortInput(effort)).toBe(effort);
  for (const alias of [" default ", "AUTO", "none", "-"]) expect(normalizeEffortInput(alias)).toBe("");
  expect(normalizeEffortInput(" High ")).toBe("high");
  expect(normalizeEffortInput("maximum")).toBeNull();

  const message = { client_msg_id: "msg-1", text: "hello" };
  const frame = { type: "chat_send", ...message };
  expect(SendChatRequestSchema.parse(message).effort).toBeUndefined();
  expect(SendChatRequestSchema.parse({ ...message, effort: "xhigh" }).effort).toBe("xhigh");
  expect(SendChatRequestSchema.safeParse({ ...message, effort: "auto" }).success).toBe(false);
  expect(WsClientMessageSchema.parse({ ...frame, effort: "" })).toEqual({ ...frame, effort: "" });
  expect(WsClientMessageSchema.safeParse({ ...frame, effort: "auto" }).success).toBe(false);
});

test("resolves every provider and effort combination", () => {
  const expected: Readonly<Record<ModelProviderId, readonly ModelEffort[]>> = {
    auto: levels,
    gateway: ["", "low", "medium", "high", "high", "high"],
    claude: ["", "low", "medium", "high", "high", "max"],
    "claude-carbon": ["", "low", "medium", "high", "high", "max"],
    codex: ["", "low", "medium", "high", "xhigh", "xhigh"],
    agy: levels,
    gemini: ["", "", "", "", "", ""],
    deterministic: ["", "", "", "", "", ""],
  };
  for (const provider of ModelProviderIdSchema.options) {
    const supported = provider !== "gemini" && provider !== "deterministic";
    expect(PROVIDER_EFFORT_CAPABILITIES[provider].levels).toEqual(levels.filter((level, index) =>
      level !== "" && expected[provider][index] === level));
    for (const [index, requested] of levels.entries()) {
      const result = resolveEffectiveEffort(provider, requested);
      expect(result.requested).toBe(requested);
      expect(result.applied).toBe(expected[provider][index]!);
      expect(result.supported).toBe(supported);
      if (!supported) expect(result.note).toMatch(/不支持设置推理强度/u);
      else if (result.applied !== requested) expect(result.note).toContain(requested + " 降为 " + result.applied);
      else expect(result.note).toBeNull();
    }
  }
  expect(formatEffortSummary("agy", "")).toContain("引擎默认");
  expect(formatEffortSummary("codex", "max")).toContain("max 降为 xhigh");
  expect(formatEffortSummary("gemini", "high")).toContain("Gemini CLI 不支持");
});

test("validates both patch forms and canonicalizes the Antigravity alias", () => {
  expect(normalizeProviderId("antigravity")).toBe("agy");
  expect(normalizeProviderId("gemini")).toBe("gemini");
  expect(ModelProviderIdSchema.safeParse("antigravity").success).toBe(false);
  expect(modelConfigSchema.parse({ provider: "antigravity" }).provider).toBe("agy");
  expect(ModelSelectionSchema.parse({ provider: "gemini" })).toEqual({ provider: "gemini", model: "", effort: "" });
  expect(ModelSelectionPatchSchema.parse({ patch: { provider: "antigravity" } })).toEqual({ provider: "agy" });
  expect(ModelSelectionPatchSchema.parse({ provider: "antigravity" })).toEqual({ provider: "agy" });
  expect(ModelSelectionPatchSchema.parse({ patch: { model: "", effort: "" } })).toEqual({ model: "", effort: "" });
  for (const invalid of [{}, { patch: {} }, { effort: undefined }, { effort: "auto" }, { provider: "other" },
    { patch: { effort: "high" }, model: "mixed" }, { patch: { model: null } }]) {
    expect(ModelSelectionPatchSchema.safeParse(invalid).success).toBe(false);
  }
});

test("merges local selections, remembers models per agent and preserves explicit resets", () => {
  const original = Object.freeze({
    provider: "codex", model: "codex-pinned", effort: "high", by_agent: Object.freeze({ agy: "agy-pinned" }),
  } as const);
  const switched = mergeModelSelectionPatch(original, { patch: { provider: "antigravity" } });
  expect(switched).toEqual({
    provider: "agy", model: "agy-pinned", effort: "high", by_agent: { codex: "codex-pinned", agy: "agy-pinned" },
  });
  const modelReset = mergeModelSelectionPatch(switched, { model: "" });
  expect(modelReset).toEqual({ ...switched, model: "", by_agent: { ...switched.by_agent, agy: "" } });
  const effortReset = mergeModelSelectionPatch(modelReset, { patch: { effort: "" } });
  expect(effortReset).toEqual({ ...modelReset, effort: "" });
  const restored = mergeModelSelectionPatch(effortReset, { provider: "codex" });
  expect(restored).toEqual({ ...effortReset, provider: "codex", model: "codex-pinned" });
  expect(mergeModelSelectionPatch(restored, { provider: "gemini" }).model).toBe("");
  expect(mergeModelSelectionPatch(restored, { provider: "codex" }).model).toBe("codex-pinned");
  expect(mergeModelSelectionPatch(switched, { patch: { provider: "codex", model: "" } }).model).toBe("");
  expect(original.by_agent).toEqual({ agy: "agy-pinned" });
});

function withBotToml(source: string, verify: (botDir: string, path: string) => void): void {
  const botDir = mkdtempSync(join(tmpdir(), "herdr-model-effort-"));
  const path = join(botDir, "bot.toml");
  try {
    writeFileSync(path, source, { mode: 0o644 });
    verify(botDir, path);
  } finally { rmSync(botDir, { recursive: true, force: true }); }
}

test("atomically replaces bot.toml and preserves unrelated content and settings", () => {
  const metadata = [
    "# Bot metadata", 'description = """', "[model]", 'provider = "literal text"', '"""', "allow_shell_launcher = false", "",
  ].join("\r\n");
  const otherTables = [
    "[model.env]", 'GEMINI_API_KEY = "fixture"', "", "[gateway]", 'base_url = "http://localhost:8000"', 'effort_mode = "off"',
    "[agents.gemini]", 'argv = ["gemini", "--skip-trust"]', 'protocol = "gemini"', 'models = ["gemini-fixture"]',
    'label = "Gemini"', "[agents.gemini.env]", 'TERM = "dumb"', "",
  ].join("\r\n");
  const source = metadata + [
    '["model"] # keep this comment', 'provider = "codex"', 'model = "codex-fixture"', 'effort = "medium"',
    "strict_mcp = false # preserve", "[model.by_agent]", 'agy = "agy-fixture"', "",
  ].join("\r\n") + otherTables;
  withBotToml(source, (botDir, path) => {
    const original = Bun.TOML.parse(source) as { model: Record<string, unknown> };
    const previous = openSync(path, "r");
    try {
      const patch = { patch: { provider: "antigravity", effort: "xhigh" } } as const;
      const selection = writeModelSelection(botDir, patch);
      expect(selection).toEqual({ provider: "agy", model: "agy-fixture", effort: "xhigh" });
      expect(readFileSync(previous, "utf8")).toBe(source);
      const updated = readFileSync(path, "utf8");
      expect(updated).toContain(metadata);
      expect(updated).toContain(otherTables);
      expect(updated).toContain("strict_mcp = false # preserve\r\n");
      expect(Bun.TOML.parse(updated)).toEqual({
        ...original, model: { ...original.model, ...selection, by_agent: { codex: "codex-fixture", agy: "agy-fixture" } },
      });
      const { ino, mode } = statSync(path);
      expect(mode & 0o777).toBe(0o600);
      expect(writeModelSelection(botDir, patch)).toEqual(selection);
      expect(statSync(path).ino).toBe(ino);
      expect(readdirSync(botDir)).toEqual(["bot.toml"]);
      expect(() => writeModelSelection(botDir, { patch: {} })).toThrow();
      expect(readFileSync(path, "utf8")).toBe(updated);

      const restored = writeModelSelection(botDir, { provider: "codex" });
      expect(restored).toEqual({ provider: "codex", model: "codex-fixture", effort: "xhigh" });
      const settings = readBotSettings(botDir);
      expect(settings.allow_shell_launcher).toBe(false);
      expect(settings.agents?.gemini?.protocol).toBe("gemini");
      expect(settings.agents?.gemini?.env).toEqual({ TERM: "dumb" });
      expect(resolveGatewayConfig(settings.gateway, {})?.effortMode).toBe("off");
    } finally { closeSync(previous); }
  });
});

test("updates inline and dotted TOML with the same selection semantics", () => {
  for (const source of [
    'model = { provider = "codex", model = "initial", by_agent = { agy = "old, }" }, custom = ["a", "b"] } # tail\n',
    'model.provider = "codex"\nmodel.model = "initial"\nmodel.by_agent.agy = "old, }"\nmodel.custom = ["a", "b"]\n',
    '[model]\nprovider = "codex"\nmodel = "initial"\nby_agent.agy = "old, }"\ncustom = ["a", "b"]\n',
  ]) {
    withBotToml(source, (botDir, path) => {
      expect(writeModelSelection(botDir, { provider: "agy" })).toEqual({ provider: "agy", model: "old, }", effort: "" });
      expect(writeModelSelection(botDir, { patch: { effort: "max" } })).toEqual({ provider: "agy", model: "old, }", effort: "max" });
      expect(Bun.TOML.parse(readFileSync(path, "utf8"))).toEqual({
        model: { provider: "agy", model: "old, }", effort: "max", custom: ["a", "b"], by_agent: { codex: "initial", agy: "old, }" } },
      });
    });
  }
});

test("validates launch configuration and defaults gateway effort mode to auto", () => {
  expect(gatewayConfigSchema.parse({}).effort_mode).toBe("auto");
  expect(gatewayConfigSchema.safeParse({ effort_mode: "unknown" }).success).toBe(false);
  for (const source of ['[agents.codex]\nargv = []\n', '[agents.codex]\nargv = ["codex"]\nextra = true\n']) {
    withBotToml(source, (botDir) => expect(() => readBotSettings(botDir)).toThrow());
  }
});

test("upgrades old and partially migrated thread sessions idempotently", () => {
  for (const fixture of ["legacy", "current", "with-effort", "with-gemini"] as const) {
    const db = new Database(":memory:");
    const hasEffort = fixture === "with-effort";
    const providers = fixture === "legacy"
      ? "'claude', 'codex', 'agy'" : "'auto', 'gateway', 'claude', 'claude-carbon', 'codex', 'agy'";
    const providerValues = providers + (fixture === "with-gemini" ? ", 'gemini'" : "");
    const effortColumn = hasEffort ? "effort TEXT NOT NULL DEFAULT ''," : "";
    try {
      db.exec(`
        CREATE TABLE chats (
          chat_id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_thread_id TEXT, scope_space_id TEXT, scope_repo TEXT,
          frozen_memory_epoch INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE (channel, external_thread_id)
        );
        CREATE TABLE bot_thread_sessions (
          chat_id TEXT PRIMARY KEY REFERENCES chats(chat_id) ON DELETE CASCADE, bot_id TEXT NOT NULL DEFAULT 'main',
          provider TEXT NOT NULL CHECK(provider IN (${providerValues})), model TEXT NOT NULL DEFAULT '', ${effortColumn}
          native_session_id TEXT NOT NULL, terminal_id TEXT, terminal_name TEXT, instance_id TEXT, host_id TEXT,
          core_session_id TEXT, status TEXT NOT NULL DEFAULT 'stopped', last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        INSERT INTO chats (chat_id, channel, created_at, updated_at) VALUES ('old', 'herdr_local', 1, 2);
        INSERT INTO bot_thread_sessions (chat_id, bot_id, provider, model, native_session_id, terminal_id,
          instance_id, host_id, core_session_id, status, last_error, created_at, updated_at)
          VALUES ('old', 'qa', 'codex', 'old-model', 'native', 't1', 'instance', 'host', 'core', 'failed', 'old-error', 3, 4);
      `);
      if (hasEffort) db.run("UPDATE bot_thread_sessions SET effort = 'high'");
      const getRow = () => db.query("SELECT * FROM bot_thread_sessions WHERE chat_id = 'old'").get();
      const original = getRow();
      migrateDatabase(db);
      expect(getRow()).toEqual({ ...original, effort: hasEffort ? "high" : "" });
      db.run("UPDATE bot_thread_sessions SET provider = 'gemini', effort = 'max'");
      const current = getRow();
      const version = db.query("PRAGMA schema_version").get();
      migrateDatabase(db);
      expect(db.query("PRAGMA schema_version").get()).toEqual(version);
      expect(getRow()).toEqual(current);
      expect(() => db.run("UPDATE bot_thread_sessions SET effort = 'extreme'")).toThrow(/CHECK/iu);
      expect(() => db.run("UPDATE bot_thread_sessions SET effort = NULL")).toThrow(/NOT NULL/iu);
      expect(() => db.run("UPDATE bot_thread_sessions SET provider = 'antigravity'")).toThrow(/CHECK/iu);
      db.run("DELETE FROM chats WHERE chat_id = 'old'");
      expect(getRow()).toBeNull();
    } finally { db.close(); }
  }
});

test("creates fresh thread sessions with a default effort and supports Gemini", () => {
  const db = new Database(":memory:");
  try {
    migrateDatabase(db);
    db.run("INSERT INTO chats (chat_id, channel, created_at, updated_at) VALUES ('fresh', 'herdr_local', 1, 2)");
    db.run("INSERT INTO bot_thread_sessions (chat_id, provider, native_session_id, created_at, updated_at) "
      + "VALUES ('fresh', 'gemini', 'native', 3, 4)");
    expect(db.query("SELECT provider, effort FROM bot_thread_sessions").get()).toEqual({ provider: "gemini", effort: "" });
  } finally { db.close(); }
});
