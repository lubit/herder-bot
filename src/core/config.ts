import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { BotIdSchema, findBotDirectory } from "./bot-registry.ts";
import { ModelEffortSchema } from "./model-effort.ts";
export type { BotDescriptor } from "./bot-registry.ts";

const envSchema = z.object({
  HERDR_BOT_CONFIG_DIR: z.string().min(1).optional(),
  HERDR_BOT_STATE_DIR: z.string().min(1).optional(),
});

export const spacePolicySchema = z.object({
  memory: z.enum(["on", "off"]).default("on"),
  cwd: z.string().optional(),
  repo: z.string().optional(),
});
export type SpacePolicy = Readonly<z.infer<typeof spacePolicySchema>>;

export const ModelProviderIdSchema = z.enum(["auto", "gateway", "claude", "claude-carbon", "codex", "agy", "gemini", "deterministic"]);
export type ModelProviderId = z.infer<typeof ModelProviderIdSchema>;

export function normalizeProviderId(raw: ModelProviderId | "antigravity"): ModelProviderId;
export function normalizeProviderId(raw: string): string;
export function normalizeProviderId(raw: string): string {
  return raw === "antigravity" ? "agy" : raw;
}

const modelProviderInput = ModelProviderIdSchema.or(z.literal("antigravity")).transform((value) => normalizeProviderId(value));
export const ModelNameSchema = z.string().max(128);
export const ModelSelectionSchema = z.object({
  provider: ModelProviderIdSchema,
  model: ModelNameSchema.default(""),
  effort: ModelEffortSchema.default(""),
});
export type ModelSelection = Readonly<z.infer<typeof ModelSelectionSchema>>;

const selectionPatch = z.object({
  provider: modelProviderInput.optional(),
  model: ModelNameSchema.optional(),
  effort: ModelEffortSchema.optional(),
}).strict().refine(({ provider, model, effort }) =>
  provider !== undefined || model !== undefined || effort !== undefined, "Provide at least one model selection field");

export const ModelSelectionPatchSchema = z.union([
  z.object({ patch: selectionPatch }).strict(),
  selectionPatch,
]).transform((input) => "patch" in input ? input.patch : input);
export type ModelSelectionPatchInput = Readonly<z.input<typeof ModelSelectionPatchSchema>>;
export type ModelSelectionPatch = Readonly<z.output<typeof ModelSelectionPatchSchema>>;

export const PermissionModeSchema = z.enum(["none", "ask", "auto"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

const cliCredentialKeys = z.enum([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "GEMINI_API_KEY", "GOOGLE_API_KEY",
]);

const persistedModelSelectionSchema = ModelSelectionSchema.extend({
  provider: modelProviderInput.default("auto"),
  by_agent: z.record(ModelProviderIdSchema, ModelNameSchema).optional(),
});

function extraAllowedToolError(rule: string): string | undefined {
  if (!rule) return "must not be empty";
  if (Buffer.byteLength(rule, "utf8") > 512) return "exceeds 512 UTF-8 bytes";
  if (/[\x00-\x1f\x7f,]/u.test(rule)) return "must not contain commas or ASCII control characters";

  const open = rule.indexOf("(");
  const name = open === -1 ? rule : rule.slice(0, open);
  if (!/^[A-Za-z][A-Za-z0-9_.*:-]*$/u.test(name)) return "must use Name or Name(spec) syntax";
  if (open === -1) return name === "Bash" ? "must scope Bash to a command" : undefined;
  if (!rule.endsWith(")")) return "must end with a closing parenthesis";

  const spec = rule.slice(open + 1, -1);
  if (!spec.replace(/^ +| +$/g, "")) return "must have a non-empty specifier";
  let depth = 0;
  for (const char of spec) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth < 0) return "has unbalanced parentheses";
  }
  if (depth !== 0) return "has unbalanced parentheses";

  if (name === "Bash") {
    if (/^[*: ]+$/u.test(spec)) return "has an overly broad Bash wildcard";
    if (/[;|`<>]|&&|\$\(/u.test(spec)) return "must not use shell chaining or redirection operators in Bash rules";
  }
}

export function normalizeExtraAllowedTools(raw: readonly string[]): readonly string[] {
  const field = "Invalid model.extra_allowed_tools";
  if (raw.length > 32) throw new Error(field + ": at most 32 entries are allowed");
  const rules = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const rule = entry.replace(/^ +| +$/g, "");
    const error = extraAllowedToolError(rule);
    if (error) throw new Error(field + " entry " + (index + 1) + ": " + error);
    rules.add(rule);
  }
  const normalized = [...rules];
  if (Buffer.byteLength(normalized.join(","), "utf8") > 8192) {
    throw new Error(field + ": comma-joined rules exceed 8192 UTF-8 bytes");
  }
  return Object.freeze(normalized);
}

export const modelConfigSchema = persistedModelSelectionSchema.extend({
  strict_mcp: z.boolean().default(true),
  permission_mode: PermissionModeSchema.default("none"),
  approval_timeout_ms: z.number().int().min(5_000).max(3_600_000).default(300_000),
  extra_allowed_tools: z.array(z.string()).default([]).transform((raw, ctx) => {
    try { return normalizeExtraAllowedTools(raw); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      ctx.addIssue({ code: "custom", message: error.message });
      return z.NEVER;
    }
  }),
  timeout_ms: z.number().int().min(0).max(2_147_483_647).default(180_000),
  session_idle_ms: z.number().int().min(1_000).max(3_600_000).default(1_800_000),
  env: z.record(cliCredentialKeys, z.string().max(4096)).readonly().optional(),
}).passthrough();
export type ModelConfig = Readonly<z.infer<typeof modelConfigSchema>>;
export type PermissionSettings = Pick<ModelConfig, "permission_mode" | "approval_timeout_ms" | "extra_allowed_tools">;

type ModelsByAgent = NonNullable<ModelConfig["by_agent"]>;
type RememberedSelection = ModelSelection & { readonly by_agent?: Readonly<ModelsByAgent> };

export function mergeModelSelectionPatch(current: RememberedSelection, input: ModelSelectionPatchInput):
  ModelSelection & { readonly by_agent: Readonly<ModelsByAgent> } {
  const patch = ModelSelectionPatchSchema.parse(input);
  const provider = patch.provider ?? current.provider;
  const remembered = { ...current.by_agent, [current.provider]: current.model };
  const model = patch.model ?? (provider === current.provider ? current.model : remembered[provider] ?? "");
  return {
    provider, model, effort: patch.effort ?? current.effort,
    by_agent: { ...remembered, [provider]: model },
  };
}

export const gatewayConfigSchema = z.object({
  format: z.enum(["anthropic", "openai"]).default("anthropic"),
  base_url: z.string().max(1024).default(""),
  api_key: z.string().max(4096).default(""),
  api_key_env: z.string().max(128).default(""),
  auth_header: z.enum(["x-api-key", "bearer"]).optional(),
  proxy: z.string().max(1024).default(""),
  model: ModelNameSchema.default(""),
  models: z.array(ModelNameSchema).max(64).default([]),
  max_tool_steps: z.number().int().min(1).max(32).default(8),
  effort_mode: z.enum(["auto", "output_config", "anthropic_thinking", "off"]).default("auto"),
}).passthrough();
export type GatewayConfig = Readonly<z.infer<typeof gatewayConfigSchema>>;

export interface ResolvedGatewayConfig {
  readonly format: "anthropic" | "openai";
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly authHeader: "x-api-key" | "bearer";
  readonly proxy?: string;
  readonly proxySource?: "config" | "env";
  readonly model: string;
  readonly models: readonly string[];
  readonly maxToolSteps: number;
  readonly effortMode?: GatewayConfig["effort_mode"];
}

const pathValue = z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/u);
export const workerIsolationSchema = z.enum(["host", "sandbox"]);
export type WorkerIsolation = z.infer<typeof workerIsolationSchema>;

const botSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  home: pathValue.optional(),
  allowed_repos: z.array(pathValue).readonly().optional(),
  allowed_tools: z.array(z.string().min(1)).readonly().optional(),
  can_delegate_to: z.array(z.lazy(() => BotIdSchema)).readonly().optional(),
  agents: z.record(z.string().min(1), z.object({
    argv: z.array(z.string().min(1)).min(1),
    protocol: z.enum(["claude", "codex", "agy", "gemini"]).optional(),
    env: z.record(z.string(), z.string()).optional(),
    models: z.array(ModelNameSchema).optional(),
    label: z.string().optional(),
  }).strict()).optional(),
  allow_shell_launcher: z.boolean().optional(),
  worker: z.object({ isolation: workerIsolationSchema.optional() }).default({}),
  model: modelConfigSchema.default({}),
  gateway: gatewayConfigSchema.default({}),
  spaces: z.record(spacePolicySchema).default({}),
  dlp: z.object({ secrets: z.array(z.string().min(1)).default([]) }).default({}),
}).passthrough();
export type BotSettings = Readonly<z.infer<typeof botSchema> & {
  readonly worker: Readonly<{ isolation: WorkerIsolation }>;
}>;

export interface BotConfig {
  readonly botId: string;
  readonly configDir: string;
  readonly botDir: string;
  readonly home: string;
  readonly memoryDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly bot: BotSettings;
}

export function assertContainedPath(root: string, path: string): void {
  const base = resolve(root);
  const target = resolve(path);
  const remainder = relative(base, target);
  if (isAbsolute(remainder) || remainder === ".." || remainder.startsWith(".." + sep)) {
    throw new Error("Path escapes configuration root: " + path);
  }
  const parts = target.split(sep).filter(Boolean);
  let entry: string = sep;
  let physical: string = sep;
  for (const part of parts) {
    entry = join(entry, part);
    physical = join(physical, part);
    const info = lstatSync(entry, { throwIfNoEntry: false });
    if (!info) return;
    const actual = realpathSync(entry);
    // macOS exposes these system directories through fixed aliases at the filesystem root.
    if (process.platform === "darwin" && info.isSymbolicLink() && ["/tmp", "/var", "/etc"].includes(entry)
      && actual === "/private" + entry) {
      physical = actual;
      continue;
    }
    if (info.isSymbolicLink() || actual !== physical || ((entry === base || entry !== target) && !info.isDirectory())) {
      throw new Error("Unsafe path under configuration root: " + entry);
    }
  }
}

export function readBotFileBytes(path: string, root = dirname(path)): Buffer | undefined {
  assertContainedPath(root, path);
  const expected = lstatSync(path, { throwIfNoEntry: false });
  if (!expected) return undefined;
  if (!expected.isFile()) throw new Error("Expected a regular Bot file: " + path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new Error("Bot file changed while opening: " + path);
    }
    assertContainedPath(root, path);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function readBotFile(path: string, root = dirname(path)): string | undefined {
  return readBotFileBytes(path, root)?.toString("utf8");
}

export function parseBotSettings(source: Uint8Array | undefined, botId: string): BotSettings {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
  const settings = botSchema.parse(Bun.TOML.parse(text));
  if (botId !== "main" && settings.model.extra_allowed_tools.length > 0) {
    throw new Error("model.extra_allowed_tools is only supported for the main bot (bot_id=" + botId + ")");
  }
  if (botId !== "main" && settings.model.permission_mode !== "none") {
    throw new Error("model.permission_mode = " + JSON.stringify(settings.model.permission_mode)
      + " is only supported for the main bot (bot_id=" + botId + ")");
  }
  return { ...settings, worker: { isolation: settings.worker.isolation ?? (botId === "main" ? "host" : "sandbox") } };
}

export function readBotSettings(botDir: string, botId = basename(resolve(botDir))): BotSettings {
  return parseBotSettings(readBotFileBytes(join(botDir, "bot.toml")), botId);
}

export function ensurePrivateDirectory(directory: string): void {
  try { assertContainedPath(directory, directory); }
  catch (cause) { throw new Error("Expected an owned state directory: " + directory, { cause }); }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("Expected an owned state directory: " + directory);
  }
  if ((info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
}

function seed(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function resolveModelConfig(config: ModelConfig, env: NodeJS.ProcessEnv, botId = "main"): ModelConfig {
  const override = botId === "main" ? env.HERDR_BOT_MODEL?.trim() : undefined;
  if (!override) return config;
  const provider = ModelProviderIdSchema.parse(normalizeProviderId(override));
  return provider === config.provider ? config : { ...config, provider, model: config.by_agent?.[provider] ?? "" };
}

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function extractProxySecrets(proxyUrl: string | undefined): readonly string[] {
  if (!proxyUrl) return [];
  let url: URL;
  try { url = new URL(proxyUrl); } catch { return []; }
  const { username, password } = url;
  if (!username && !password) return [];

  const decode = (value: string): string => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const user = decode(username);
  const pass = decode(password);
  const rawCredentials = username + ":" + password;
  const credentials = user + ":" + pass;
  return [...new Set([
    username, user, password, pass, rawCredentials, credentials,
    Buffer.from(rawCredentials).toString("base64"), Buffer.from(credentials).toString("base64"),
  ].filter(Boolean))];
}

export function resolveGatewayConfig(config: GatewayConfig | undefined, env = process.env, botId = "main"): ResolvedGatewayConfig | null {
  const main = botId === "main";
  const envProxy = main ? normalizeProxyUrl(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) : undefined;
  // An invalid explicit proxy is reported when the gateway is used, so it cannot silently fall back.
  const configuredProxy = config?.proxy.trim();
  const resolveSource = (rawUrl: string, format: ResolvedGatewayConfig["format"], apiKey: string,
    model: string, authHeader?: ResolvedGatewayConfig["authHeader"]): ResolvedGatewayConfig | null => {
    let url: URL;
    try { url = new URL(rawUrl); } catch { return null; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const isLoopback = loopbackHosts.has(url.hostname);
    if (!apiKey && !isLoopback) return null;

    const models = [...new Set((config?.models ?? []).map((name) => name.trim()).filter(Boolean))];
    const selected = model.trim();
    if (selected && !models.includes(selected)) models.unshift(selected);
    const proxy = isLoopback ? undefined : (configuredProxy || envProxy);
    return {
      format, baseUrl: rawUrl.replace(/\/+$/u, ""), apiKey, model, models,
      authHeader: authHeader ?? (format === "openai" ? "bearer" : "x-api-key"),
      ...(proxy ? { proxy, proxySource: configuredProxy ? "config" : "env" } : {}),
      ...(config?.effort_mode && config.effort_mode !== "auto" ? { effortMode: config.effort_mode } : {}),
      maxToolSteps: config?.max_tool_steps ?? 8,
    };
  };

  const gatewayKey = (main && env.HERDR_BOT_GATEWAY_API_KEY?.trim()) || "";
  const configUrl = config?.base_url.trim();
  if (config && configUrl) {
    const key = config.api_key.trim() || (config.api_key_env ? env[config.api_key_env]?.trim() : "") || gatewayKey;
    return resolveSource(configUrl, config.format, key, config.model, config.auth_header);
  }
  if (!main) return null;
  const gatewayUrl = env.HERDR_BOT_GATEWAY_URL?.trim();
  if (gatewayUrl) {
    const format = env.HERDR_BOT_GATEWAY_FORMAT;
    return resolveSource(gatewayUrl, format === "openai" || format === "anthropic" ? format : config?.format ?? "anthropic",
      gatewayKey, env.HERDR_BOT_GATEWAY_MODEL?.trim() || config?.model || "", config?.auth_header);
  }
  const anthropicUrl = env.ANTHROPIC_BASE_URL?.trim();
  if (anthropicUrl) {
    const token = env.ANTHROPIC_AUTH_TOKEN?.trim();
    const key = token || env.ANTHROPIC_API_KEY?.trim();
    return key ? resolveSource(anthropicUrl, "anthropic", key,
      env.ANTHROPIC_MODEL?.trim() || env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME?.trim() || config?.model || "",
      token ? "bearer" : "x-api-key") : null;
  }
  const openAiUrl = env.OPENAI_BASE_URL?.trim();
  const openAiKey = env.OPENAI_API_KEY?.trim();
  return openAiUrl && openAiKey
    ? resolveSource(openAiUrl, "openai", openAiKey, env.OPENAI_MODEL?.trim() || config?.model || "", "bearer")
    : null;
}

export function collectRuntimeSecrets(config: BotConfig, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const gateway = resolveGatewayConfig(config.bot.gateway, env, config.botId);
  return [...new Set([
    ...config.bot.dlp.secrets, ...(gateway?.apiKey ? [gateway.apiKey] : []), ...extractProxySecrets(gateway?.proxy),
    ...Object.entries(config.bot.model.env ?? {}).flatMap(([key, value]) => key.endsWith("_URL") || !value ? [] : [value]),
  ])];
}

const inheritedCliKeys = new Set(["TERM", "LANG", "TZ", "PATH", "HOME", "TMPDIR"]);

export function botCliEnvironment(
  config: { readonly botId: string; readonly home?: string; readonly bot: { readonly model: ModelConfig } },
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (config.botId === "main") return { ...process.env, ...env, ...config.bot.model.env };
  const { home } = config;
  const inherited = Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    value !== undefined && (inheritedCliKeys.has(key) || key.startsWith("LC_"))));
  const directories = home ? { HOME: home, CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"), XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share") } : {};
  return { PATH: "/usr/bin:/bin", ...inherited, ...directories, ...config.bot.model.env };
}

const tomlTokens = /"""(?:\\[\s\S]|"{1,2}(?!")|[^"\\])*"{3,5}|'''(?:'{1,2}(?!')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[\[\]{},]|\r?\n/gu;
const tomlKey = String.raw`(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')`;
const tomlPath = tomlKey + "(?:[ \\t]*\\.[ \\t]*" + tomlKey + ")*";
const tomlHeader = new RegExp("^[ \\t]*\\[[ \\t]*(" + tomlPath + ")[ \\t]*\\]", "u");
const tomlAssignment = new RegExp("^[ \\t]*(" + tomlPath + ")[ \\t]*=[ \\t]*", "u");

// Keep newlines and commas inside quoted strings, arrays and tables in the same statement.
function splitToml(source: string, inline = false): { readonly parts: readonly string[]; readonly end: number } {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const { 0: token, index } of source.matchAll(tomlTokens)) {
    if (inline && depth === 0 && token === "}") {
      return { parts: [...parts, source.slice(start, index)], end: index };
    }
    if (token === "[" || token === "{") depth++;
    if (token === "]" || token === "}") depth--;
    if (depth === 0 && (inline ? token === "," : token.endsWith("\n"))) {
      parts.push(source.slice(start, inline ? index : index + token.length));
      start = index + token.length;
    }
  }
  return { parts: [...parts, source.slice(start)], end: source.length };
}

function tomlKeys(path: string): readonly string[] {
  return Array.from(path.matchAll(new RegExp(tomlKey, "gu")), ([key]) => {
    if (key.startsWith('"')) return (Bun.TOML.parse("key = " + key) as { key: string }).key;
    return key.startsWith("'") ? key.slice(1, -1) : key;
  });
}

const selectionKeys = new Set<string | undefined>(["provider", "model", "effort", "by_agent"]);

function renderModelSelection(source: string, selection: ModelSelection, byAgent: Readonly<ModelsByAgent>): string {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const assignment = (key: string, value: string) => key + " = " + JSON.stringify(value).replaceAll("\u007f", "\\u007f");
  const fields = [assignment("provider", selection.provider), assignment("model", selection.model), assignment("effort", selection.effort)];
  const memories = Object.entries(byAgent).map(([provider, model]) => assignment(provider, model));
  const lines = (values: readonly string[]) => [...values, ""].join(newline);
  const lineBreak = (value: string) => value && !value.endsWith("\n") ? newline : "";
  let table: readonly string[] | null = [];
  let hasModelTable = false;
  let hasMemoryTable = false;
  let hasInlineModel = false;
  let hasDottedModel = false;
  const updated = splitToml(source).parts.map((line) => {
    const header = tomlHeader.exec(line);
    if (header) {
      table = tomlKeys(header[1]!);
      if (table[0] === "model" && table.length === 1) {
        hasModelTable = true;
        return line + lineBreak(line) + lines(fields);
      }
      if (table[0] === "model" && table[1] === "by_agent" && table.length === 2) {
        hasMemoryTable = true;
        return line + lineBreak(line) + lines(memories);
      }
      return line;
    }
    if (line.trimStart().startsWith("[[")) table = null;
    const pair = tomlAssignment.exec(line);
    if (!pair || !table) return line;
    const path = [...table, ...tomlKeys(pair[1]!)];
    if (path[0] !== "model") return line;
    if (path.length === 1 && line[pair[0].length] === "{") {
      hasInlineModel = true;
      const start = pair[0].length + 1;
      const { parts, end } = splitToml(line.slice(start), true);
      const settings = parts.map((part) => part.trim()).filter((part) => {
        const key = tomlAssignment.exec(part)?.[1];
        return key && !selectionKeys.has(tomlKeys(key)[0]);
      });
      return line.slice(0, start) + " " + [
        ...fields, "by_agent = { " + memories.join(", ") + " }", ...settings,
      ].join(", ") + " " + line.slice(start + end);
    }
    if (table.length === 0) hasDottedModel = true;
    return selectionKeys.has(path[1]) ? "" : line;
  }).join("");
  if (hasInlineModel) return updated;
  const withModel = hasModelTable ? updated : hasDottedModel
    ? lines(fields.map((field) => "model." + field)) + updated
    : updated + lineBreak(updated) + lines(["[model]", ...fields]);
  return hasMemoryTable ? withModel : withModel + lineBreak(withModel) + lines(["", "[model.by_agent]", ...memories]);
}

export function writeModelSelection(botDir: string, input: ModelSelectionPatchInput): ModelSelection {
  const path = join(botDir, "bot.toml");
  const previous = readBotFile(path);
  const source = previous ?? "";
  const original = Bun.TOML.parse(source) as { model?: Record<string, unknown> };
  const { by_agent, ...selection } = mergeModelSelectionPatch(persistedModelSelectionSchema.parse(original.model ?? {}), input);
  const expected = { ...original, model: { ...original.model, ...selection, by_agent } };
  if (isDeepStrictEqual(original, expected)) return selection;
  const updated = renderModelSelection(source, selection, by_agent);
  if (!isDeepStrictEqual(Bun.TOML.parse(updated), expected)) {
    throw new Error("Could not update [model] without changing other bot.toml settings");
  }

  replaceBotToml(path, previous, updated);
  return selection;
}

function replaceBotToml(path: string, previous: string | undefined, updated: string): void {
  const temporary = path + ".tmp." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, updated); }
    finally { closeSync(fd); }
    if (readBotFile(path) !== previous) throw new Error("bot.toml changed while being updated");
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

function renderPermissionMode(source: string, mode: PermissionMode, replacing: boolean): string {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const value = JSON.stringify(mode);
  const assignment = "permission_mode = " + value;
  const lineBreak = (text: string) => text && !text.endsWith("\n") ? newline : "";
  const replaceValue = (part: string, offset: number) => {
    const token = part.slice(offset).matchAll(tomlTokens).next().value;
    if (token?.index !== 0 || !/^["']/u.test(token[0])) throw new Error("Expected a TOML string for model.permission_mode");
    return part.slice(0, offset) + value + part.slice(offset + token[0].length);
  };
  let table: readonly string[] | null = [];
  let written = false;
  let dottedModel = false;
  const updated = splitToml(source).parts.map((line) => {
    const header = tomlHeader.exec(line);
    if (header) {
      table = tomlKeys(header[1]!);
      if (!replacing && table.length === 1 && table[0] === "model") {
        written = true;
        return line + lineBreak(line) + assignment + newline;
      }
      return line;
    }
    if (line.trimStart().startsWith("[[")) table = null;
    const pair = tomlAssignment.exec(line);
    if (!pair || !table) return line;
    const path = [...table, ...tomlKeys(pair[1]!)];
    if (path[0] !== "model") return line;
    if (path.length === 1 && line[pair[0].length] === "{") {
      const offset = pair[0].length + 1;
      const { parts, end } = splitToml(line.slice(offset), true);
      const content = line.slice(offset, offset + end);
      const fields = replacing ? parts.map((part) => {
        const field = tomlAssignment.exec(part);
        return field && tomlKeys(field[1]!).join("\0") === "permission_mode" ? replaceValue(part, field[0].length) : part;
      }).join(",") : " " + assignment + (content.trim() ? "," + content : " ");
      written = true;
      return line.slice(0, offset) + fields + line.slice(offset + end);
    }
    if (table.length === 0) dottedModel = true;
    if (path.length !== 2 || path[1] !== "permission_mode") return line;
    written = true;
    return replaceValue(line, pair[0].length);
  }).join("");
  if (written) return updated;
  if (dottedModel) return "model." + assignment + newline + updated;
  return updated + lineBreak(updated) + "[model]" + newline + assignment + newline;
}

export function writePermissionMode(botDir: string, input: PermissionMode, botId = basename(resolve(botDir))): ModelConfig {
  const mode = PermissionModeSchema.parse(input);
  const path = join(botDir, "bot.toml");
  const previous = readBotFile(path);
  const source = previous ?? "";
  const original = Bun.TOML.parse(source) as { model?: Record<string, unknown> };
  const expected = { ...original, model: { ...original.model, permission_mode: mode } };
  const updated = isDeepStrictEqual(original, expected) ? source : renderPermissionMode(source, mode, Object.hasOwn(original.model ?? {}, "permission_mode"));
  if (!isDeepStrictEqual(Bun.TOML.parse(updated), expected)) {
    throw new Error("Could not update model.permission_mode without changing other bot.toml settings");
  }
  const { model } = parseBotSettings(Buffer.from(updated), botId);
  if (source !== updated) replaceBotToml(path, previous, updated);
  return model;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, botId = "main"): BotConfig {
  return loadBotConfig(botId, env);
}

export function resolveBotConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HERDR_BOT_CONFIG_DIR ?? join(homedir(), ".config", "herdr-core"));
}

export function loadBotConfig(botId: string, env: NodeJS.ProcessEnv = process.env): BotConfig {
  BotIdSchema.parse(botId);
  const overrides = envSchema.parse(env);
  const configDir = resolveBotConfigDir(overrides);
  const stateDir = resolve(overrides.HERDR_BOT_STATE_DIR ?? join(homedir(), ".local", "state", "herdr-bot"));
  const memoryDir = join(configDir, "memory");
  assertContainedPath(configDir, configDir);
  ensurePrivateDirectory(stateDir);
  if (botId === "main") {
    for (const directory of [configDir, join(configDir, "bots"), join(configDir, "bots", "main"), memoryDir]) {
      assertContainedPath(configDir, directory);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(directory).isDirectory()) throw new Error("Expected a Bot directory: " + directory);
    }
  }
  assertContainedPath(configDir, memoryDir);
  const botDir = findBotDirectory(configDir, botId);
  if (!botDir) throw new Error("Unknown or unsafe Bot: " + botId);
  if (botId === "main") {
    seed(join(botDir, "bot.toml"), '[model]\nprovider = "auto"\nmodel = ""\nstrict_mcp = true\ntimeout_ms = 180000\n\n[spaces]\n\n[dlp]\nsecrets = []\n');
    seed(join(botDir, "SOUL.md"), "# Herdr Bot\n\nPrefer verified evidence and respect the memory policy of each Space.\n");
    seed(join(botDir, "MEMORY.md"), "# Memory index\n\nThe frozen index is refreshed between sessions.\n");
    const userFile = join(memoryDir, "USER.md");
    assertContainedPath(configDir, userFile);
    seed(userFile, "# User preferences\n");
  }
  const bot = readBotSettings(botDir, botId);
  return {
    botId, configDir, botDir, memoryDir, stateDir, home: resolve(botDir, bot.home ?? "."), bot,
    dbPath: join(stateDir, "botd.sqlite"), socketPath: join(stateDir, "botd.sock"),
  };
}
