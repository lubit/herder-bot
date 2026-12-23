import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { WorkerIsolation } from "./config.ts";

export const CLI_AGENT_PROTOCOLS = ["claude", "codex", "agy", "gemini"] as const;
export type CliAgentProtocol = (typeof CLI_AGENT_PROTOCOLS)[number];
export const BUILTIN_CLI_AGENT_IDS = ["claude", "claude-carbon", "codex", "agy", "gemini"] as const;
export type BuiltinCliAgentId = (typeof BUILTIN_CLI_AGENT_IDS)[number];
export type LaunchSource = "bot-config" | "herdr-program" | "herdr-menu" | "shell-function" | "path" | "fallback";

export const BUILTIN_CLI_PROTOCOLS: Readonly<Record<BuiltinCliAgentId, CliAgentProtocol>> = Object.freeze({
  claude: "claude", "claude-carbon": "claude", codex: "codex", agy: "agy", gemini: "gemini",
});
const AGENT_KEY_ALIASES: Readonly<Record<string, BuiltinCliAgentId>> = Object.freeze({ antigravity: "agy" });
// Static command snippets keyed strictly by whitelisted BuiltinCliAgentId (zero dynamic interpolation).
const SHELL_FUNCTION_SCRIPTS: Readonly<Record<BuiltinCliAgentId, string>> = Object.freeze({
  claude: 'claude "$@"', "claude-carbon": 'claude-carbon "$@"',
  codex: 'codex "$@"', agy: 'agy "$@"', gemini: 'gemini "$@"',
});

const WHENCE_BEGIN = "__HERDR_WHENCE_BEGIN__";
const WHENCE_END = "__HERDR_WHENCE_END__";
const FN_START_PREFIX = "__HERDR_FN_START__ ";
const FN_END = "__HERDR_FN_END__";
const WHENCE_PROBE_SCRIPT = [
  `printf '${WHENCE_BEGIN}\\n'`, "whence -w claude claude-carbon codex agy gemini",
  "for __hb_cmd in claude claude-carbon codex agy gemini; do",
  '  if [[ "$(whence -w "$__hb_cmd" 2>/dev/null)" == *": function" ]]; then',
  `    printf '${FN_START_PREFIX}%s\\n' "$__hb_cmd"; whence -f "$__hb_cmd" 2>/dev/null; printf '\\n${FN_END}\\n'`,
  `  fi; done; printf '${WHENCE_END}\\n'`,
].join("\n");

const MAX_HERDR_JSON_BYTES = 1_048_576;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_SHELL_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_SHELL_PROBE_TIMEOUT_MS = 1_500;
const MAX_CACHE_ENTRIES = 64;
const SAFE_SINGLE_LINE = /^[^\x00-\x1f\x7f]+$/u;
const SAFE_ENV_VALUE = /^[^\x00-\x1f\x7f]{0,4096}$/u;
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const IGNORED_PROGRAM_KEYS = new Set(["herdr-bot"]);
export const WORKER_ENV_OVERRIDES = "HC_BOT_WORKER_ENV_OVERRIDES";

export interface BotAgentLaunchConfig {
  readonly command?: string; readonly argv?: readonly string[]; readonly args?: readonly string[];
  readonly argvPrefix?: readonly string[]; readonly run?: readonly string[]; readonly protocol?: CliAgentProtocol;
  readonly env?: Readonly<Record<string, string>>; readonly models?: readonly string[]; readonly label?: string;
}
export interface ResolvedCliLaunch {
  readonly id: string; readonly protocol: CliAgentProtocol; readonly command: string;
  readonly argvPrefix: readonly string[]; readonly source: LaunchSource; readonly displayTarget: string;
  readonly launchSignature: string; readonly envOverrides?: Readonly<Record<string, string>>;
  readonly models?: readonly string[]; readonly label?: string;
}
export interface HerdrExternalAgent {
  readonly key: string; readonly name: string; readonly installed: boolean;
  readonly run: readonly string[]; readonly source: "herdr-menu" | "herdr-program";
}
export interface HerdrMenuAgentMeta { readonly name: string; readonly installed: boolean; readonly run: readonly string[]; }
export interface HerdrAgentDiscoveryResult {
  readonly launches: Readonly<Record<BuiltinCliAgentId, ResolvedCliLaunch | undefined>>;
  readonly herdrExtras: readonly HerdrExternalAgent[];
  readonly menuMeta: Readonly<Record<string, HerdrMenuAgentMeta>>;
}
export type ShellCommandKind = "function" | "command" | "alias" | "builtin" | "reserved" | "hashed" | "none";
export interface ShellCommandInfo { readonly kind: ShellCommandKind; readonly definition?: string; readonly targetHint?: string; }
export type ShellProbeResult = Readonly<Partial<Record<BuiltinCliAgentId, ShellCommandInfo>>>;
export type ShellProbeFn = (
  commands: readonly BuiltinCliAgentId[],
  context: { readonly homeDir: string; readonly cwd: string; readonly timeoutMs: number },
) => ShellProbeResult | undefined;
export interface DiscoverHerdrAgentsOptions {
  readonly botId?: string; readonly herdrAppHome?: string; readonly homeDir?: string; readonly pathEnv?: string;
  readonly botAgents?: Readonly<Record<string, BotAgentLaunchConfig | undefined>>;
  readonly workerIsolation?: WorkerIsolation;
  readonly allowShellLauncher?: boolean; readonly shellProbeTimeoutMs?: number;
  readonly cacheTtlMs?: number; readonly disableCache?: boolean;
  readonly readJsonFile?: (filePath: string) => unknown | undefined; readonly probeShell?: ShellProbeFn;
  readonly statMtime?: (filePath: string) => number | null | undefined;
  readonly detectExecutable?: (command: string, fallback?: string) => string | undefined;
  readonly now?: () => number;
}

const discoveryCache = new Map<string, { readonly expiresAt: number; readonly result: HerdrAgentDiscoveryResult }>();
const shellProbeCache = new Map<string, { mtime: number | null; expiresAt: number; result: ShellProbeResult }>();
const callbackIds = new WeakMap<Function, number>();
let nextCallbackId = 1;

function callbackToken(fn: Function | undefined): string {
  if (!fn) return "default";
  let id = callbackIds.get(fn);
  if (id === undefined) { id = nextCallbackId++; callbackIds.set(fn, id); }
  return "fn#" + id;
}

export function clearHerdrAgentDiscoveryCache(): void {
  discoveryCache.clear();
  shellProbeCache.clear();
}
export function isBuiltinCliAgentId(value: string): value is BuiltinCliAgentId { return Object.hasOwn(BUILTIN_CLI_PROTOCOLS, value); }
export function isCliAgentProtocol(value: string): value is CliAgentProtocol { return (CLI_AGENT_PROTOCOLS as readonly string[]).includes(value); }
export function resolveBuiltinCliAlias(key: string): BuiltinCliAgentId | undefined {
  const norm = key.trim().toLowerCase();
  return isBuiltinCliAgentId(norm) ? norm : (Object.hasOwn(AGENT_KEY_ALIASES, norm) ? AGENT_KEY_ALIASES[norm] : undefined);
}
const canonicalAgentKey = (key: string): string => {
  const norm = key.trim().toLowerCase();
  return Object.hasOwn(AGENT_KEY_ALIASES, norm) ? AGENT_KEY_ALIASES[norm]! : norm;
};
const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const isSafeNonEmptyArg = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 4096 && SAFE_SINGLE_LINE.test(value);
const isSafeArg = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 4096 && (value.length === 0 || SAFE_SINGLE_LINE.test(value));
const sanitizeDisplay = (text: string, maxLen = 128): string =>
  stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f]/gu, "").trim().slice(0, maxLen);

function parseSafeRunArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64 || !isSafeNonEmptyArg(raw[0])) return undefined;
  const out: string[] = [raw[0].trim()];
  for (let i = 1; i < raw.length; i++) { if (!isSafeArg(raw[i])) return undefined; out.push(raw[i]); }
  return Object.freeze(out);
}

export function parseSafeEnvOverrides(raw: unknown): Readonly<Record<string, string>> | null | undefined {
  if (raw === undefined) return undefined;
  const obj = asObject(raw);
  if (!obj) return null;
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!SAFE_ENV_KEY.test(k) || typeof v !== "string" || !SAFE_ENV_VALUE.test(v)) return null;
    result[k] = v;
  }
  return Object.keys(result).length > 0 ? Object.freeze(result) : undefined;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

export function computeLaunchSignature(input: {
  readonly command: string; readonly argvPrefix: readonly string[]; readonly source: LaunchSource;
  readonly envOverrides?: Readonly<Record<string, string>>; readonly definitionHash?: string;
}): string {
  const env = input.envOverrides ?? {};
  // Keep the object keys in the same order as the Rust BTreeMap.
  const base = {
    argvPrefix: input.argvPrefix, command: input.command,
    ...(input.definitionHash === undefined ? {} : { definitionHash: input.definitionHash }),
    envOverrides: Object.keys(env).sort().map((key) => [key, sha256(env[key]!)]),
    source: input.source,
  };
  return sha256(JSON.stringify(base)).slice(0, 16);
}

export function readSafeJsonFile(filePath: string): unknown | undefined {
  const expected = lstatSync(filePath, { throwIfNoEntry: false });
  if (!expected || expected.isSymbolicLink() || !expected.isFile()) return undefined;
  if (process.getuid && expected.uid !== process.getuid()) return undefined;
  let fd: number;
  try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return undefined; }
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size > MAX_HERDR_JSON_BYTES) return undefined;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch { return undefined; }
  finally { closeSync(fd); }
}

function defaultStatMtime(filePath: string): number | null {
  const info = lstatSync(filePath, { throwIfNoEntry: false });
  return !info ? null : (info.isSymbolicLink() ? -1 : info.mtimeMs);
}

function isExecutableRegularFile(candidate: string): boolean {
  try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); }
  catch { return false; }
}

export function findExecutableInPath(command: string, pathEnv = process.env.PATH ?? "/usr/bin:/bin"): string | undefined {
  if (!command || !pathEnv) return undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, command);
    if (isExecutableRegularFile(candidate)) return candidate;
  }
  return undefined;
}

function normalizeScriptHint(rawPath: string, homeDir?: string): string {
  let cleaned = sanitizeDisplay(rawPath.replace(/^["']|["']$/gu, ""), 160).replace(/^(?:\$HOME|\$\{HOME\}|~)\//u, "");
  if (homeDir) {
    const prefix = homeDir.endsWith("/") ? homeDir : homeDir + "/";
    if (cleaned.startsWith(prefix)) cleaned = cleaned.slice(prefix.length);
  }
  const segments = cleaned.split("/").filter(Boolean);
  return cleaned.startsWith("/") && segments.length > 3 ? segments.slice(-3).join("/") : sanitizeDisplay(cleaned, 96);
}

const SHELL_KEYWORDS = new Set([
  "local", "export", "typeset", "declare", "unset", "setopt", "unsetopt", "if", "then", "else", "elif", "fi",
  "for", "while", "do", "done", "case", "esac", "in", "return", "echo", "printf", "shift", "true", "false", "[", "[[",
]);
const SHELL_WRAPPERS = new Set(["command", "exec", "builtin", "nohup", "env", "time"]);
const INTERPRETERS = new Set(["python", "python3", "node", "bun", "bash", "sh", "zsh", "ruby", "perl", "uv"]);

export function extractFunctionTargetHint(definition: string, _agentId?: BuiltinCliAgentId, homeDir?: string): string | undefined {
  const lines = stripVTControlCharacters(definition).split(/\r?\n/u).map((l) => l.trim()).filter((l) =>
    l && !l.startsWith("#") && l !== "{" && l !== "}" && !/^[A-Za-z0-9_-]+\s*\(\)\s*\{?$/u.test(l));
  const tokenRegex = /(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`;&|()]*)|"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`;&|()]+))/gu;
  let fallbackCommand: string | undefined;
  for (const line of lines) {
    const tokens = [...line.replace(/\s+#.*$/u, "").trim().matchAll(tokenRegex)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[0] ?? "").filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!) || SHELL_WRAPPERS.has(tokens[idx]!))) idx++;
    const cmd = tokens[idx];
    if (!cmd || SHELL_KEYWORDS.has(cmd)) continue;
    const isInterpreter = INTERPRETERS.has(cmd.includes("/") ? (cmd.split("/").pop() ?? cmd) : cmd);
    for (let j = isInterpreter ? idx + 1 : idx; j < tokens.length; j++) {
      const tok = tokens[j]!;
      if (tok.startsWith("-") || tok === "$@" || tok === "$*" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
      if (tok.includes("/") && !tok.includes("://")) { const hint = normalizeScriptHint(tok, homeDir); if (hint) return hint; }
    }
    if (isInterpreter) {
      const arg = tokens.slice(idx + 1).find((tok) => !tok.startsWith("-") && tok !== "$@" && tok !== "$*");
      if (arg) return normalizeScriptHint(arg, homeDir);
    } else if (!fallbackCommand) {
      fallbackCommand = cmd.includes("/") ? normalizeScriptHint(cmd, homeDir) : sanitizeDisplay(cmd, 64);
    }
  }
  return fallbackCommand;
}

const VALID_SHELL_KINDS = new Set<ShellCommandKind>(["function", "command", "alias", "builtin", "reserved", "hashed", "none"]);

export function parseShellProbeOutput(stdout: string): ShellProbeResult {
  const beginIdx = stdout.indexOf(WHENCE_BEGIN);
  const endIdx = stdout.indexOf(WHENCE_END);
  const scoped = beginIdx >= 0 ? stdout.slice(beginIdx + WHENCE_BEGIN.length, endIdx > beginIdx ? endIdx : undefined) : stdout;
  const entries: Partial<Record<BuiltinCliAgentId, { kind: ShellCommandKind; definition?: string }>> = {};
  let activeFn: BuiltinCliAgentId | undefined;
  let fnBuffer: string[] = [];

  for (const rawLine of scoped.split(/\r?\n/u)) {
    if (activeFn) {
      if (rawLine.trim() === FN_END) {
        if (entries[activeFn]) entries[activeFn]!.definition = fnBuffer.join("\n").trim();
        activeFn = undefined; fnBuffer = [];
      } else { fnBuffer.push(rawLine); }
      continue;
    }
    if (rawLine.startsWith(FN_START_PREFIX)) {
      const name = rawLine.slice(FN_START_PREFIX.length).trim();
      if (isBuiltinCliAgentId(name)) { activeFn = name; fnBuffer = []; entries[name] ??= { kind: "function" }; }
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*([a-z]+)\s*$/u.exec(rawLine.trim());
    if (match && isBuiltinCliAgentId(match[1]!) && VALID_SHELL_KINDS.has(match[2] as ShellCommandKind)) {
      entries[match[1]!] = { ...entries[match[1]!], kind: match[2] as ShellCommandKind };
    }
  }
  return Object.freeze(entries);
}

function defaultProbeShell(
  _commands: readonly BuiltinCliAgentId[],
  context: { readonly homeDir: string; readonly cwd: string; readonly timeoutMs: number },
): ShellProbeResult | undefined {
  const env = context.homeDir !== homedir() ? { ...process.env, HOME: context.homeDir, ZDOTDIR: context.homeDir } : process.env;
  const result = spawnSync("/bin/zsh", ["-lic", WHENCE_PROBE_SCRIPT], {
    cwd: context.cwd, stdio: ["ignore", "pipe", "pipe"], timeout: context.timeoutMs, encoding: "utf8", maxBuffer: 256 * 1024, env,
  });
  const stdout = result.stdout;
  if (result.error || result.status !== 0 || typeof stdout !== "string"
    || !stdout.includes(WHENCE_BEGIN) || !stdout.includes(WHENCE_END)) return;
  return parseShellProbeOutput(stdout);
}

function createLaunchRecord(input: {
  readonly id: BuiltinCliAgentId; readonly protocol?: CliAgentProtocol; readonly command: string;
  readonly argvPrefix: readonly string[]; readonly source: LaunchSource; readonly displayTarget?: string;
  readonly envOverrides?: Readonly<Record<string, string>>; readonly models?: readonly string[];
  readonly label?: string; readonly definitionHash?: string;
}): ResolvedCliLaunch {
  const argvPrefix = Object.freeze([...input.argvPrefix]);
  const displayTarget = input.displayTarget
    ?? sanitizeDisplay(argvPrefix.length > 0 ? [input.command, ...argvPrefix].join(" ") : input.command, 160);
  return Object.freeze({
    id: input.id, protocol: input.protocol ?? BUILTIN_CLI_PROTOCOLS[input.id],
    command: input.command, argvPrefix, source: input.source, displayTarget,
    launchSignature: computeLaunchSignature({
      command: input.command, argvPrefix, source: input.source,
      envOverrides: input.envOverrides, definitionHash: input.definitionHash,
    }),
    ...(input.envOverrides ? { envOverrides: input.envOverrides } : {}),
    ...(input.models ? { models: input.models } : {}),
    ...(input.label ? { label: input.label } : {}),
  });
}

export function buildShellFunctionLaunch(
  id: BuiltinCliAgentId, info?: ShellCommandInfo, homeDir?: string, label?: string,
): ResolvedCliLaunch {
  if (!isBuiltinCliAgentId(id)) throw new Error("Refusing shell-function launch for non-whitelisted agent id: " + String(id));
  const hint = info?.targetHint ? sanitizeDisplay(info.targetHint, 96) : (info?.definition ? extractFunctionTargetHint(info.definition, id, homeDir) : undefined);
  const definitionHash = info?.definition ? createHash("sha256").update(info.definition, "utf8").digest("hex").slice(0, 16) : undefined;
  return createLaunchRecord({
    id, command: "/bin/zsh", argvPrefix: ["-lic", SHELL_FUNCTION_SCRIPTS[id], "--"], source: "shell-function",
    displayTarget: hint ? `zsh function (${hint})` : "zsh function", label, definitionHash,
  });
}

function resolveBotConfigLaunch(id: BuiltinCliAgentId, cfg: BotAgentLaunchConfig, fallbackLabel?: string): ResolvedCliLaunch | undefined {
  const rawRun = cfg.argv ?? cfg.run;
  let command: string;
  let argvPrefix: readonly string[];
  if (rawRun !== undefined) {
    const parsed = parseSafeRunArray(rawRun);
    if (!parsed) return undefined;
    command = parsed[0]!; argvPrefix = parsed.slice(1);
  } else if (cfg.command !== undefined) {
    if (!isSafeNonEmptyArg(cfg.command)) return undefined;
    const rawExtra = cfg.argvPrefix ?? cfg.args ?? [];
    if (!Array.isArray(rawExtra) || rawExtra.length > 63 || !rawExtra.every(isSafeArg)) return undefined;
    command = cfg.command.trim(); argvPrefix = rawExtra;
  } else { return undefined; }

  const protocol = cfg.protocol ?? BUILTIN_CLI_PROTOCOLS[id];
  if (!isCliAgentProtocol(protocol)) return undefined;
  const envOverrides = parseSafeEnvOverrides(cfg.env);
  if (envOverrides === null) return undefined;
  const models = Array.isArray(cfg.models) ? Object.freeze([...new Set(cfg.models.filter(isSafeNonEmptyArg).map((m) => m.trim()))]) : undefined;
  return createLaunchRecord({
    id, protocol, command, argvPrefix, source: "bot-config", envOverrides,
    models: models && models.length > 0 ? models : undefined,
    label: isSafeNonEmptyArg(cfg.label) ? cfg.label.trim() : fallbackLabel,
  });
}

interface ParsedProgramEntry { readonly key: string; readonly name: string; readonly hasRunField: boolean; readonly run?: readonly string[]; }

function parseProgramsJson(raw: unknown): ReadonlyMap<string, ParsedProgramEntry> {
  const out = new Map<string, ParsedProgramEntry>();
  const programs = asObject(asObject(raw)?.programs);
  if (!programs) return out;
  for (const [rawKey, rawEntry] of Object.entries(programs)) {
    const entry = asObject(rawEntry);
    const key = rawKey.trim().toLowerCase();
    if (!entry || !key) continue;
    const hasRunField = Object.hasOwn(entry, "run") && entry.run != null;
    out.set(key, {
      key, name: isSafeNonEmptyArg(entry.name) ? entry.name.trim() : rawKey.trim(),
      hasRunField, run: hasRunField ? parseSafeRunArray(entry.run) : undefined,
    });
  }
  return out;
}

function parseSharedMenuAgents(raw: unknown): ReadonlyMap<string, HerdrMenuAgentMeta> {
  const out = new Map<string, HerdrMenuAgentMeta>();
  const scopeVal = asObject(asObject(raw)?.["new-menu.agents"])?.[""];
  if (scopeVal === undefined || scopeVal === null) return out;
  const addEntry = (rawKey: string, obj: Record<string, unknown>) => {
    const key = canonicalAgentKey(rawKey);
    if (!key || (out.has(key) && rawKey.trim().toLowerCase() !== key)) return;
    const run = obj.run !== undefined
      ? (parseSafeRunArray(obj.run) ?? [])
      : (isSafeNonEmptyArg(obj.command)
          ? Object.freeze([obj.command.trim(), ...(Array.isArray(obj.args) && obj.args.every(isSafeArg) ? obj.args : [])])
          : []);
    out.set(key, Object.freeze({ name: isSafeNonEmptyArg(obj.name) ? obj.name.trim() : key, installed: obj.installed === true, run }));
  };
  const list = Array.isArray(scopeVal) ? scopeVal : (Array.isArray(asObject(scopeVal)?.agents) ? asObject(scopeVal)!.agents as unknown[] : undefined);
  if (list) {
    for (const item of list) {
      const obj = asObject(item);
      const rawKey = obj && (isSafeNonEmptyArg(obj.key) ? obj.key : (isSafeNonEmptyArg(obj.id) ? obj.id : undefined));
      if (obj && rawKey) addEntry(rawKey, obj);
    }
    return out;
  }
  const record = asObject(scopeVal);
  if (record) for (const [rawKey, value] of Object.entries(record)) { const obj = asObject(value); if (obj) addEntry(rawKey, obj); }
  return out;
}

function builtinFallbackPaths(id: BuiltinCliAgentId, homeDir: string, useHost: boolean): readonly string[] {
  if (!useHost) return [];
  if (id === "claude-carbon") return [join(homeDir, ".local", "share", "claude-carbon", "outputs", "claude-carbon")];
  return id === "agy" ? [join(homeDir, ".local", "bin", "agy"), "/opt/homebrew/bin/agy"] : [];
}

const resolveTrustedCwd = (homeDir: string): string => {
  try { return statSync(homeDir).isDirectory() ? homeDir : "/"; } catch { return "/"; }
};

function resolveShellProbe(options: DiscoverHerdrAgentsOptions, homeDir: string, shellDir: string, pathEnv: string,
  mtime: number | null, now: number): { expiresAt: number; result: ShellProbeResult } {
  const ttl = options.cacheTtlMs ?? DEFAULT_SHELL_CACHE_TTL_MS;
  const timeoutMs = options.shellProbeTimeoutMs ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS;
  const key = JSON.stringify([homeDir, shellDir, pathEnv, callbackToken(options.probeShell), callbackToken(options.statMtime), timeoutMs]);
  const useCache = !options.disableCache && ttl > 0;
  const previous = useCache ? shellProbeCache.get(key) : undefined;
  if (previous?.mtime === mtime && previous.expiresAt > now) return previous;
  const result = (options.probeShell ?? defaultProbeShell)(BUILTIN_CLI_AGENT_IDS, {
    homeDir, cwd: resolveTrustedCwd(homeDir), timeoutMs,
  });
  // Keep the last valid launcher during a failed probe and retry on a shorter interval.
  const entry = { mtime, expiresAt: now + (result ? ttl : Math.min(ttl, DEFAULT_CACHE_TTL_MS)), result: result ?? previous?.result ?? {} };
  if (useCache) {
    if (shellProbeCache.size >= MAX_CACHE_ENTRIES && !previous) {
      const oldest = shellProbeCache.keys().next().value;
      if (oldest !== undefined) shellProbeCache.delete(oldest);
    }
    shellProbeCache.set(key, entry);
  }
  return entry;
}

export function discoverHerdrAgents(options: DiscoverHerdrAgentsOptions = {}): HerdrAgentDiscoveryResult {
  const botId = options.botId ?? "main";
  const workerIsolation = options.workerIsolation;
  const useHost = workerIsolation === undefined ? botId === "main" : workerIsolation === "host";
  const homeDir = options.homeDir ?? homedir();
  const herdrAppHome = workerIsolation === "sandbox" ? undefined
    : options.herdrAppHome ?? (useHost ? join(homeDir, ".config", "herdr-app") : undefined);
  const inheritedPath = options.pathEnv ?? process.env.PATH ?? "/usr/bin:/bin";
  const pathEnv = workerIsolation === "sandbox"
    ? inheritedPath.split(delimiter).filter((dir) => isAbsolute(dir) && SAFE_SINGLE_LINE.test(dir)).join(delimiter)
    : inheritedPath;
  const readJson = options.readJsonFile ?? readSafeJsonFile;
  const statMtime = options.statMtime ?? defaultStatMtime;
  const now = (options.now ?? Date.now)();
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const hasMockFs = options.detectExecutable !== undefined || options.readJsonFile !== undefined || options.statMtime !== undefined;
  const allowShell = useHost && (options.allowShellLauncher ?? (options.probeShell !== undefined || !hasMockFs));
  const shellDir = homeDir === homedir() ? process.env.ZDOTDIR || homeDir : homeDir;
  const shellMtime = allowShell ? statMtime(join(shellDir, ".zshrc")) ?? null : null;
  const programsPath = herdrAppHome ? join(herdrAppHome, "programs.json") : undefined;
  const sharedPath = herdrAppHome ? join(herdrAppHome, "shared.json") : undefined;
  const cacheKey = JSON.stringify([
    botId, workerIsolation, herdrAppHome ?? "", homeDir, pathEnv, allowShell,
    allowShell ? shellDir : null, shellMtime, options.shellProbeTimeoutMs ?? null, options.cacheTtlMs ?? null,
    programsPath ? (statMtime(programsPath) ?? null) : null, sharedPath ? (statMtime(sharedPath) ?? null) : null,
    sha256(JSON.stringify(options.botAgents ?? null)), callbackToken(options.readJsonFile), callbackToken(options.probeShell),
    callbackToken(options.detectExecutable), callbackToken(options.statMtime),
  ]);
  if (!options.disableCache && cacheTtlMs > 0) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.result;
  }

  const programsMap = programsPath ? parseProgramsJson(readJson(programsPath)) : new Map<string, ParsedProgramEntry>();
  const menuMap = sharedPath ? parseSharedMenuAgents(readJson(sharedPath)) : new Map<string, HerdrMenuAgentMeta>();
  const shell = allowShell ? resolveShellProbe(options, homeDir, shellDir, pathEnv, shellMtime, now) : undefined;
  const shellProbe = shell?.result ?? {};

  const launchesMutable: Record<BuiltinCliAgentId, ResolvedCliLaunch | undefined> = {
    claude: undefined, "claude-carbon": undefined, codex: undefined, agy: undefined, gemini: undefined,
  };
  for (const id of BUILTIN_CLI_AGENT_IDS) {
    const menu = menuMap.get(id);
    const label = menu?.name;
    const fromHerdrRun = (run: readonly string[], source: "herdr-program" | "herdr-menu", name?: string) => {
      // The app launches bare commands in a login shell. Pass the configured argv as data.
      const useShell = workerIsolation === "host" && allowShell && !run[0]!.includes("/");
      const definition = useShell ? shellProbe[run[0] as BuiltinCliAgentId]?.definition : undefined;
      return createLaunchRecord({
        id, command: useShell ? "/bin/zsh" : run[0]!,
        argvPrefix: useShell ? ["-lic", '"$@"', "--", ...run] : run.slice(1), source, label: name,
        definitionHash: definition ? sha256(definition).slice(0, 16) : undefined,
      });
    };
    // 1. Explicit bot.toml [agents.<id>] — misconfigured entries never silently fall back.
    if (options.botAgents && Object.hasOwn(options.botAgents, id) && options.botAgents[id] !== undefined) {
      launchesMutable[id] = resolveBotConfigLaunch(id, options.botAgents[id]!, label);
      continue;
    }
    // 2. ~/.config/herdr-app/programs.json (supports alias antigravity -> agy).
    const directProg = programsMap.get(id);
    const aliasProg = id === "agy" ? programsMap.get("antigravity") : undefined;
    const prog = directProg?.hasRunField ? directProg : (aliasProg?.hasRunField ? aliasProg : directProg ?? aliasProg);
    if (prog?.hasRunField) {
      if (prog.run) launchesMutable[id] = fromHerdrRun(prog.run, "herdr-program", prog.name || label);
      continue;
    }
    // The menu is interactive. Brain launches keep their protocol-specific arguments.
    if (workerIsolation === "host" && menu?.installed && menu.run.length > 0) {
      launchesMutable[id] = fromHerdrRun(menu.run, "herdr-menu", label);
      continue;
    }
    // 4. Login shell function (when host launchers are enabled).
    if (allowShell && shellProbe[id]?.kind === "function") {
      launchesMutable[id] = buildShellFunctionLaunch(id, shellProbe[id], homeDir, label);
      continue;
    }
    // 5. Current Bot PATH.
    const fromPath = options.detectExecutable ? options.detectExecutable(id, undefined) : findExecutableInPath(id, pathEnv);
    if (fromPath) {
      launchesMutable[id] = createLaunchRecord({ id, command: fromPath, argvPrefix: [], source: "path", label });
      continue;
    }
    // 6. Built-in fallback paths (available only when host discovery is enabled).
    for (const candidate of builtinFallbackPaths(id, homeDir, useHost)) {
      const found = options.detectExecutable ? options.detectExecutable(id, candidate) : (isExecutableRegularFile(candidate) ? candidate : undefined);
      if (found) { launchesMutable[id] = createLaunchRecord({ id, command: found, argvPrefix: [], source: "fallback", label }); break; }
    }
    if (workerIsolation !== undefined && !launchesMutable[id]) {
      // Core's terminal may have PATH entries that the daemon did not inherit.
      launchesMutable[id] = createLaunchRecord({ id, command: id, argvPrefix: [], source: "fallback", label });
    }
  }

  const extras: HerdrExternalAgent[] = [];
  const seenExtras = new Set<string>();
  for (const [key, meta] of menuMap.entries()) {
    if (isBuiltinCliAgentId(key) || !meta.installed) continue;
    extras.push(Object.freeze({
      key, name: meta.name, installed: true,
      run: meta.run.length > 0 ? meta.run : (programsMap.get(key)?.run ?? Object.freeze([])), source: "herdr-menu" as const,
    }));
    seenExtras.add(key);
  }
  for (const [rawKey, prog] of programsMap.entries()) {
    const key = canonicalAgentKey(rawKey);
    if (isBuiltinCliAgentId(key) || IGNORED_PROGRAM_KEYS.has(key) || seenExtras.has(key) || !prog.run || menuMap.get(key)?.installed === false) continue;
    extras.push(Object.freeze({ key, name: prog.name, installed: true, run: prog.run, source: "herdr-program" as const }));
    seenExtras.add(key);
  }

  const result: HerdrAgentDiscoveryResult = Object.freeze({
    launches: Object.freeze(launchesMutable),
    herdrExtras: Object.freeze(extras),
    menuMeta: Object.freeze(Object.fromEntries(menuMap)),
  });
  if (!options.disableCache && cacheTtlMs > 0) {
    if (discoveryCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = discoveryCache.keys().next().value;
      if (oldestKey !== undefined) discoveryCache.delete(oldestKey);
    }
    discoveryCache.set(cacheKey, { expiresAt: Math.min(now + cacheTtlMs, shell?.expiresAt ?? Infinity), result });
  }
  return result;
}

export function resolveWorkerLaunch(agent: BuiltinCliAgentId, isolation: WorkerIsolation,
  options: Omit<DiscoverHerdrAgentsOptions, "workerIsolation"> = {}): ResolvedCliLaunch {
  const launch = discoverHerdrAgents({ ...options, workerIsolation: isolation }).launches[agent];
  if (!launch) throw new Error("Invalid Worker launch configuration for agent " + agent);
  return launch;
}
