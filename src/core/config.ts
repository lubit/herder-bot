import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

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

export const ModelProviderIdSchema = z.enum(["auto", "gateway", "claude", "claude-carbon", "codex", "agy", "deterministic"]);
export type ModelProviderId = z.infer<typeof ModelProviderIdSchema>;
export const ModelNameSchema = z.string().max(128);
export const ModelSelectionSchema = z.object({
  provider: ModelProviderIdSchema,
  model: ModelNameSchema.default(""),
});
export type ModelSelection = Readonly<z.infer<typeof ModelSelectionSchema>>;

export const modelConfigSchema = ModelSelectionSchema.extend({
  provider: ModelProviderIdSchema.default("auto"),
  strict_mcp: z.boolean().default(true),
  timeout_ms: z.number().int().positive().max(2_147_483_647).default(180_000),
  session_idle_ms: z.number().int().min(1_000).max(3_600_000).default(600_000),
}).passthrough();
export type ModelConfig = Readonly<z.infer<typeof modelConfigSchema>>;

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
}

const botSchema = z.object({
  model: modelConfigSchema.default({}),
  gateway: gatewayConfigSchema.default({}),
  spaces: z.record(spacePolicySchema).default({}),
  dlp: z.object({ secrets: z.array(z.string().min(1)).default([]) }).default({}),
}).passthrough();

export interface BotConfig {
  readonly configDir: string;
  readonly botDir: string;
  readonly memoryDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly bot: Readonly<z.infer<typeof botSchema>>;
}

export function ensurePrivateDirectory(directory: string): void {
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

export function resolveModelConfig(config: ModelConfig, env: NodeJS.ProcessEnv): ModelConfig {
  const override = env.HERDR_BOT_MODEL?.trim();
  if (!override || override === config.provider) return config;
  return { ...config, provider: ModelProviderIdSchema.parse(override), model: "" };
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

export function resolveGatewayConfig(config: GatewayConfig | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedGatewayConfig | null {
  const envProxy = normalizeProxyUrl(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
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
      maxToolSteps: config?.max_tool_steps ?? 8,
    };
  };

  const gatewayKey = env.HERDR_BOT_GATEWAY_API_KEY?.trim() || "";
  const configUrl = config?.base_url.trim();
  if (config && configUrl) {
    const key = config.api_key.trim() || (config.api_key_env ? env[config.api_key_env]?.trim() : "") || gatewayKey;
    return resolveSource(configUrl, config.format, key, config.model, config.auth_header);
  }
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
  const gateway = resolveGatewayConfig(config.bot.gateway, env);
  return [...new Set([
    ...config.bot.dlp.secrets, ...(gateway?.apiKey ? [gateway.apiKey] : []), ...extractProxySecrets(gateway?.proxy),
  ])];
}

export function writeModelSelection(botDir: string, selection: ModelSelection): void {
  const path = join(botDir, "bot.toml");
  let source = "";
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const original = Bun.TOML.parse(source) as { model?: Record<string, unknown> };
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const fields = ["provider = " + JSON.stringify(selection.provider), "model = " + JSON.stringify(selection.model), ""].join(newline);
  const header = /^[ \t]*\[[ \t]*(?:model|"model"|'model')[ \t]*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/m.exec(source);
  let updated: string;
  if (header) {
    const start = header.index + header[0].length;
    const tail = source.slice(start);
    const end = /^[ \t]*\[/m.exec(tail)?.index ?? tail.length;
    const assignments = /^[ \t]*(?:provider|"provider"|'provider'|model|"model"|'model')[ \t]*=[ \t]*(?:"""[\s\S]*?"""|'''[\s\S]*?'''|[^\r\n]*)(?:[^\r\n]*)(?:\r?\n|$)/gm;
    const separator = header[0].endsWith("\n") ? "" : newline;
    updated = source.slice(0, start) + separator + fields + tail.slice(0, end).replace(assignments, "") + tail.slice(end);
  } else {
    updated = source + (source && !source.endsWith("\n") ? newline : "") + "[model]" + newline + fields;
  }
  const expected = { ...original, model: { ...original.model, ...selection } };
  if (!isDeepStrictEqual(Bun.TOML.parse(updated), expected)) {
    throw new Error("Could not update [model] without changing other bot.toml settings");
  }
  if (updated === source) return;

  const temporary = path + ".tmp." + randomUUID();
  writeFileSync(temporary, updated, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const overrides = envSchema.parse(env);
  const configDir = resolve(overrides.HERDR_BOT_CONFIG_DIR ?? join(homedir(), ".config", "herdr-core"));
  const stateDir = resolve(overrides.HERDR_BOT_STATE_DIR ?? join(homedir(), ".local", "state", "herdr-bot"));
  const botDir = join(configDir, "bots", "main");
  const memoryDir = join(configDir, "memory");
  ensurePrivateDirectory(stateDir);
  for (const directory of [botDir, memoryDir]) mkdirSync(directory, { recursive: true, mode: 0o700 });

  const toml = join(botDir, "bot.toml");
  seed(toml, '[model]\nprovider = "auto"\nmodel = ""\nstrict_mcp = true\ntimeout_ms = 180000\n\n[spaces]\n\n[dlp]\nsecrets = []\n');
  seed(join(botDir, "SOUL.md"), "# Herdr Bot\n\nPrefer verified evidence and respect the memory policy of each Space.\n");
  seed(join(botDir, "MEMORY.md"), "# Memory index\n\nThe frozen index is refreshed between sessions.\n");
  seed(join(memoryDir, "USER.md"), "# User preferences\n");
  return {
    configDir, botDir, memoryDir, stateDir,
    dbPath: join(stateDir, "botd.sqlite"), socketPath: join(stateDir, "botd.sock"),
    bot: botSchema.parse(Bun.TOML.parse(readFileSync(toml, "utf8"))),
  };
}
