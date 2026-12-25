import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { PermissionMode } from "../core/config.ts";
import { redactJson, redactText, type JsonValue } from "../core/redact.ts";
import { asObject, type JsonObject } from "./cli-process.ts";
import type {
  ApprovalDecision, ApprovalReason, DecideApprovalRequest, ToolApprovalRequest, ToolApprovalResolved,
} from "./contracts.ts";

const MAX_TEXT_LENGTH = 240;
const MAX_BASH_RULE_BYTES = 240;
const MAX_BASH_PARSE_BYTES = 2048;
const MAX_RESOLVED = 512;
const MAX_PENDING_PER_TURN = 32;

interface BashSegment {
  readonly argv: readonly string[];
  readonly text: string;
  readonly pipedToNext: boolean;
}

const SAFE_REDIRECT = /^(?:[12]?>\/dev\/null|2>&1)(?=$|[ \t;&|])/u;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;

export function splitBashSegments(command: string): readonly BashSegment[] | null {
  if (Buffer.byteLength(command) > MAX_BASH_PARSE_BYTES || /[\x00-\x08\x0a-\x1f\x7f]/u.test(command)) return null;
  const segments: BashSegment[] = [];
  let argv: string[] = [];
  let word = "";
  let wordStart = -1;
  let segmentStart = 0;
  let segmentEnd = 0;
  let quote: "'" | '"' | null = null;
  const endWord = () => {
    if (wordStart < 0) return;
    argv.push(word);
    word = "";
    wordStart = -1;
  };
  const endSegment = (pipedToNext: boolean) => {
    endWord();
    if (!argv[0] || ENV_ASSIGNMENT.test(argv[0])) return false;
    // Keep source quoting and escapes in exact rules, and only strip shell blanks between segments.
    segments.push({ argv, pipedToNext, text: command.slice(segmentStart, segmentEnd).replace(/^[ \t]+/u, "") });
    argv = [];
    return true;
  };

  for (let offset = 0; offset < command.length; offset++) {
    const char = command[offset]!;
    const next = command[offset + 1];
    if (quote === null) {
      if (char === " " || char === "\t") {
        endWord();
        continue;
      }
      if (char === "|" || char === ";" || char === "&") {
        const doubled = char !== ";" && char === next;
        if ((char === "&" && !doubled) || !endSegment(char === "|" && !doubled)) return null;
        if (doubled) offset++;
        segmentStart = segmentEnd = offset + 1;
        continue;
      }
      if (char === ">" || (wordStart < 0 && (char === "1" || char === "2") && next === ">")) {
        // A contiguous, unquoted number before '>' is a file descriptor, not an argument.
        if (wordStart >= 0 && /^\d+$/u.test(command.slice(wordStart, offset))) return null;
        const redirection = SAFE_REDIRECT.exec(command.slice(offset))?.[0];
        if (!redirection) return null;
        endWord();
        offset += redirection.length - 1;
        segmentEnd = offset + 1;
        continue;
      }
      if (wordStart < 0 && char === "#") return null;
    }

    if (wordStart < 0) wordStart = offset;
    if (quote === "'") {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === "\\") {
      if (next === undefined) return null;
      if (quote === '"' && !/^[\x60$"\\]$/u.test(next)) word += char;
      else {
        word += next;
        offset++;
      }
    } else if (char === quote) {
      quote = null;
    } else if (quote === null && (char === "'" || char === '"')) {
      quote = char;
    } else {
      // Expansions can change the executable, subcommand, or option list after approval.
      if (char === "$" || char === "\x60" || ((char === "<" || char === ">") && next === "(")) return null;
      if (quote === null && "<(){}*?[".includes(char)) return null;
      word += char;
    }
    segmentEnd = offset + 1;
  }
  return quote === null && endSegment(false) ? segments : null;
}

const READONLY_BINARIES = new Set([
  "pwd", "echo", "which", "type", "basename", "dirname", "wc", "head", "tail", "uniq", "cut", "tr", "cat", "stat", "ls", "grep",
]);
const HELP_OPTIONS = new Set(["--version", "--help", "-V", "-h"]);
const HELP_BINARIES = new Set([
  "node", "npm", "npx", "bun", "uv", "python3", "python", "cargo", "rustc", "gh", "hc", "herdr-app", "km", "rkm", "mtskills", "git", "curl",
]);
const GIT_READONLY_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "merge-base", "describe", "shortlog",
]);
const GIT_REF_FLAGS = new Set([
  "--list", "--ignore-case", "--color", "--no-color", "--column", "--no-column", "--abbrev", "--no-abbrev",
]);
const GIT_REF_FILTERS = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at"]);
const KM_READONLY_SUBCOMMANDS = new Set(["get", "search", "search-space", "hierarchy-info", "comments", "ls"]);
const MTSKILLS_READONLY_SUBCOMMANDS = new Set(["list", "ls", "search", "info", "show", "read", "fetchdata"]);

function shortFlagIncludes(arg: string, flag: string): boolean {
  return arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes(flag);
}

function hasLongOption(arg: string, option: string): boolean {
  const name = arg.split("=", 1)[0]!;
  // Some supported CLIs accept abbreviated long options.
  return name.startsWith("--") && name.length > 2 && option.startsWith(name);
}

function hasOutputFlag(args: readonly string[]): boolean {
  return args.some((arg) => shortFlagIncludes(arg, "o") || arg.startsWith("--output") || hasLongOption(arg, "--output"));
}

function isGitRefList(args: readonly string[], kind: "branch" | "tag"): boolean {
  let list = kind === "branch";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return list && (kind === "tag" || i === args.length - 1);
    if (arg === "--list" || arg === "-l") {
      list = true;
      continue;
    }
    if (GIT_REF_FLAGS.has(arg) || /^--(?:sort|format|color|column|abbrev)=/u.test(arg)) continue;
    if (kind === "branch" && (/^-[arlvq]+$/u.test(arg) || ["--all", "--remotes", "--verbose", "--show-current"].includes(arg))) continue;
    if (GIT_REF_FILTERS.has(arg)) {
      const value = args[i + 1];
      if (value && !value.startsWith("-")) i++;
      continue;
    }
    if (GIT_REF_FILTERS.has(arg.split("=", 1)[0]!) && arg.includes("=")) continue;
    if (kind === "branch" || arg.startsWith("-")) return false;
  }
  return list;
}

function isGitReadonly(args: readonly string[]): boolean {
  let subcommandIndex = 0;
  while (args[subcommandIndex] === "-C") {
    if (args[subcommandIndex + 1] === undefined) return false;
    subcommandIndex += 2;
  }
  const subcommand = args[subcommandIndex];
  const options = args.slice(subcommandIndex + 1);
  if (!subcommand) return false;
  if (GIT_READONLY_SUBCOMMANDS.has(subcommand)) {
    return !options.some((arg) => arg.startsWith("--output") || hasLongOption(arg, "--output")
      || hasLongOption(arg, "--ext-diff") || hasLongOption(arg, "--textconv"));
  }
  if (subcommand === "branch" || subcommand === "tag") return isGitRefList(options, subcommand);
  if (subcommand !== "remote") return false;
  const remoteArgs = options[0] === "-v" || options[0] === "--verbose" ? options.slice(1) : options;
  return remoteArgs.length === 0 || remoteArgs[0] === "show";
}

export function isSafeReadonlySegment(argv: readonly string[]): boolean {
  const [bin, subcommand, ...rest] = argv;
  if (!bin) return false;
  const args = argv.slice(1);
  if (args.length === 1 && subcommand && HELP_OPTIONS.has(subcommand) && HELP_BINARIES.has(bin)) return true;
  if (READONLY_BINARIES.has(bin)) return true;
  switch (bin) {
    case "printf": {
      const format = subcommand === "--" ? rest[0] : subcommand;
      // Bash's builtin can assign variables through either -v or %n.
      return !subcommand?.startsWith("-v") && !/%[0-9$+#'I .*-]*[hlLjzt]*n/u.test(format ?? "");
    }
    case "file": return !args.some((arg) => shortFlagIncludes(arg, "C") || hasLongOption(arg, "--compile"));
    case "sort": return !hasOutputFlag(args) && !args.some((arg) => hasLongOption(arg, "--compress-program"));
    case "command": return rest.length === 1 && (subcommand === "-v" || subcommand === "-V");
    case "rg": return !args.some((arg) => ["--pre", "--pre-glob", "--hostname-bin"].some((option) => hasLongOption(arg, option)));
    case "find": return !args.some((arg) => ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls"].includes(arg) || arg.startsWith("-fprint"));
    case "git": return isGitReadonly(args);
    case "km":
    case "rkm": return subcommand !== undefined && KM_READONLY_SUBCOMMANDS.has(subcommand)
      && (subcommand !== "get" || !hasOutputFlag(rest));
    case "mtskills": return subcommand !== undefined && (MTSKILLS_READONLY_SUBCOMMANDS.has(subcommand)
      || (/^[a-z][a-z0-9-]*$/u.test(subcommand) && rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")));
    default: return false;
  }
}

const KM_SESSION_SUBCOMMANDS = new Set(["get", "comments", "search", "ls", "sync", "drawio", "plantuml"]);
const MTSKILLS_SESSION_SUBCOMMANDS = new Set(["i", "install", "fetchdata", "list", "search", "info", "read"]);
const PACKAGE_MANAGERS = new Set(["npm", "uv", "bun", "cargo"]);
const PACKAGE_SESSION_SUBCOMMANDS = new Set([
  "install", "i", "add", "test", "run", "build", "check", "pip", "sync", "venv", "info", "view", "list", "ls",
]);
const NO_SESSION_BINARIES = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "nu", "eval", "exec", "sudo", "doas", "env", "xargs",
  "source", "builtin", "command", "cd", "export", "alias", "unalias", "set", "shopt", "trap", "enable", "time",
  "node", "deno", "npx", "ruby", "perl", "php", "lua", "sed", "awk",
]);

export function deriveSegmentSessionRule({ argv: [bin, subcommand], text }: BashSegment): string | null {
  if (!bin || !/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/u.test(bin) || NO_SESSION_BINARIES.has(bin) || /^python(?:\d+(?:\.\d+)?)?$/u.test(bin)) return null;
  if (subcommand !== undefined && (
    ((bin === "km" || bin === "rkm") && KM_SESSION_SUBCOMMANDS.has(subcommand))
    || (bin === "mtskills" && MTSKILLS_SESSION_SUBCOMMANDS.has(subcommand))
    || (PACKAGE_MANAGERS.has(bin) && PACKAGE_SESSION_SUBCOMMANDS.has(subcommand))
  )) return "Bash(" + bin + " " + subcommand + " *)";
  return Buffer.byteLength(text) <= MAX_BASH_RULE_BYTES ? "Bash(" + text + ")" : null;
}

interface ApprovalEvaluation {
  readonly ruleKey: string | null;
  readonly automatic?: "safe_readonly" | "session_rule";
}

const NO_RULE = { ruleKey: null };

function evaluateBashApproval(command: string, rules?: ReadonlySet<string>): ApprovalEvaluation {
  const segments = splitBashSegments(command);
  if (!segments) return NO_RULE;
  const missing = new Set<string>();
  let matched: string | undefined;
  for (const [i, segment] of segments.entries()) {
    if (isSafeReadonlySegment(segment.argv)) continue;
    if (segments[i - 1]?.pipedToNext) return NO_RULE;
    const rule = deriveSegmentSessionRule(segment);
    if (rule === null) return NO_RULE;
    if (rules?.has(rule)) matched ??= rule;
    else missing.add(rule);
  }
  if (missing.size > 1) return NO_RULE;
  if (missing.size === 1) return { ruleKey: missing.values().next().value! };
  return matched === undefined ? { ruleKey: null, automatic: "safe_readonly" } : { ruleKey: matched, automatic: "session_rule" };
}

function evaluateApproval(toolName: string, rawInput: Readonly<JsonObject>, rules?: ReadonlySet<string>): ApprovalEvaluation {
  if (toolName === "Bash") return typeof rawInput.command === "string" ? evaluateBashApproval(rawInput.command, rules) : NO_RULE;
  let ruleKey: string | null = null;
  if (toolName === "WebSearch") ruleKey = "WebSearch";
  if (toolName === "WebFetch" && typeof rawInput.url === "string") {
    const url = URL.parse(rawInput.url.trim());
    if (url?.hostname && (url.protocol === "http:" || url.protocol === "https:")) {
      ruleKey = "WebFetch(domain:" + url.hostname.toLowerCase() + ")";
    }
  }
  return ruleKey !== null && rules?.has(ruleKey) ? { ruleKey, automatic: "session_rule" } : { ruleKey };
}

export function deriveApprovalRule(toolName: string, rawInput: Readonly<JsonObject>): {
  readonly ruleKey: string | null;
  readonly allowSessionSupported: boolean;
} {
  const { ruleKey } = evaluateApproval(toolName, rawInput);
  return { ruleKey, allowSessionSupported: ruleKey !== null };
}

export type ApprovalEvent =
  | { readonly kind: "tool_approval_request"; readonly payload: ToolApprovalRequest }
  | { readonly kind: "tool_approval_resolved"; readonly payload: ToolApprovalResolved };
export type ApprovalListener = (event: ApprovalEvent, waiting: boolean) => void;

export interface ControlToolRequest {
  readonly requestId: string;
  readonly toolName: string;
  readonly displayName: string;
  readonly description: string;
  readonly decisionReason: string;
  readonly input: unknown;
}

interface ApprovalScope {
  readonly chatId: string;
  readonly turnId: string;
  readonly mode: Exclude<PermissionMode, "none">;
  readonly timeoutMs: number;
  readonly rules: Set<string>;
  readonly respond: (decision: ApprovalDecision, message?: string) => boolean;
  readonly notify: ApprovalListener;
}

interface PendingApproval {
  readonly payload: ToolApprovalRequest;
  readonly scope: ApprovalScope;
  readonly ruleKey: string | null;
  readonly timer?: ReturnType<typeof setTimeout>;
}

export class ApprovalDecisionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, code: string) { super(code); }
}

const DENIAL_MESSAGES = {
  user: "Tool use denied by user",
  timeout: "Tool approval timed out",
  cancelled: "Turn cancelled",
  process_exit: "CLI session closed",
  mode_downgrade: "Tool approval mode is disabled",
} satisfies Record<Exclude<ApprovalReason, "session_rule" | "safe_readonly">, string>;

export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly resolved = new Map<string, {
    readonly chatId: string; readonly turnId: string; readonly decision: ApprovalDecision;
  }>();
  private readonly literalSecrets: RegExp | undefined;

  constructor(private readonly secrets: readonly string[] = []) {
    const literals = secrets.filter(Boolean).toSorted((a, b) => b.length - a.length)
      .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    this.literalSecrets = literals.length ? new RegExp(literals.join("|"), "gu") : undefined;
  }

  private safeText(value: string): string {
    const stripped = stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
    // Configured secrets can appear inside CLI request IDs and URLs.
    const masked = this.literalSecrets ? stripped.replace(this.literalSecrets, "[REDACTED]") : stripped;
    const redacted = redactText(masked);
    return Array.from(redacted).slice(0, MAX_TEXT_LENGTH).join("");
  }

  list(chatId: string): readonly ToolApprovalRequest[] {
    return [...this.pending.values()].filter(({ scope }) => scope.chatId === chatId).map(({ payload }) => payload);
  }

  hasPendingTurn(turnId: string): boolean {
    return [...this.pending.values()].some(({ scope }) => scope.turnId === turnId);
  }

  request(tool: ControlToolRequest, scope: ApprovalScope): void {
    const { toolName } = tool;
    const input = asObject(tool.input) ?? {};
    const { ruleKey, automatic } = evaluateApproval(toolName, input, scope.rules);
    const preview = toolName === "Bash" ? input.command : toolName === "WebFetch" ? input.url : toolName === "WebSearch" ? input.query : undefined;
    const summary = this.safeText(typeof preview === "string" && preview
      ? preview : JSON.stringify(redactJson(tool.input as JsonValue, this.secrets)));
    const createdAt = Date.now();
    const payload: ToolApprovalRequest = {
      approval_id: "appr_" + randomUUID(), request_id: this.safeText(tool.requestId),
      chat_id: scope.chatId, turn_id: scope.turnId,
      tool_name: this.safeText(toolName), display_name: this.safeText(tool.displayName || toolName), summary,
      description: this.safeText(tool.description) || null, decision_reason: this.safeText(tool.decisionReason) || null,
      rule_key: ruleKey === null ? null : this.safeText(ruleKey), allow_session_supported: ruleKey !== null,
      created_at: createdAt, expires_at: createdAt + scope.timeoutMs,
    };
    if (automatic !== undefined) {
      this.finish({ payload, scope, ruleKey }, automatic === "safe_readonly" ? "allow_once" : "allow_session", automatic);
      return;
    }
    const waiting = [...this.pending.values()].filter((entry) => entry.scope.turnId === scope.turnId).length;
    if (waiting >= MAX_PENDING_PER_TURN) throw new Error("Too many pending tool approvals in one turn");
    const timer = setTimeout(() => {
      const entry = this.pending.get(payload.approval_id);
      if (entry) this.finish(entry, "deny", "timeout");
    }, Math.max(0, payload.expires_at - Date.now()));
    timer.unref?.();
    this.pending.set(payload.approval_id, { payload, scope, ruleKey, timer });
    scope.notify({ kind: "tool_approval_request", payload }, true);
  }

  decide(input: DecideApprovalRequest, enabled: (mode: ApprovalScope["mode"]) => boolean): {
    readonly ok: true; readonly approval_id: string; readonly decision: ApprovalDecision; readonly already_resolved: boolean;
  } {
    const { approval_id, chat_id, turn_id } = input;
    const entry = this.pending.get(approval_id);
    const previous = this.resolved.get(approval_id);
    const owner = entry?.scope ?? previous;
    if (!owner) throw new ApprovalDecisionError(404, "approval_not_found");
    if (owner.chatId !== chat_id) throw new ApprovalDecisionError(403, "approval_chat_mismatch");
    if (turn_id !== undefined && owner.turnId !== turn_id) throw new ApprovalDecisionError(409, "approval_turn_mismatch");
    if (previous) return { ok: true, approval_id, decision: previous.decision, already_resolved: true };
    if (!entry) throw new ApprovalDecisionError(404, "approval_not_found");
    if (!enabled(entry.scope.mode)) {
      // Reading bot.toml can synchronously settle this request and retire its session.
      if (this.pending.has(approval_id)) this.finish(entry, "deny", "mode_downgrade");
      throw new ApprovalDecisionError(409, "mode_downgrade");
    }
    if (Date.now() >= entry.payload.expires_at) {
      this.finish(entry, "deny", "timeout");
      return { ok: true, approval_id, decision: "deny", already_resolved: true };
    }
    if (input.decision === "allow_session" && entry.ruleKey === null) {
      throw new ApprovalDecisionError(400, "allow_session_not_supported");
    }
    const decision = this.finish(entry, input.decision, "user", this.safeText(input.message ?? ""));
    return { ok: true, approval_id, decision, already_resolved: false };
  }

  finishTurn(turnId: string, reason: "cancelled" | "process_exit"): void {
    for (const entry of this.pending.values()) {
      if (entry.scope.turnId === turnId) this.finish(entry, "deny", reason);
    }
  }

  downgrade(keep: PermissionMode): void {
    for (const entry of this.pending.values()) {
      if (entry.scope.mode !== keep) this.finish(entry, "deny", "mode_downgrade");
    }
  }

  private finish(entry: PendingApproval, decision: ApprovalDecision, reason: ApprovalReason, message?: string): ApprovalDecision {
    const { scope, ruleKey, payload: { approval_id, request_id, chat_id, turn_id, tool_name, summary, rule_key } } = entry;
    this.pending.delete(approval_id);
    clearTimeout(entry.timer);
    if (reason !== "cancelled" && reason !== "process_exit") {
      const denial = decision === "deny" && reason !== "session_rule" && reason !== "safe_readonly"
        ? message || DENIAL_MESSAGES[reason] : undefined;
      if (!scope.respond(decision, denial)) { decision = "deny"; reason = "process_exit"; }
    }
    if (decision === "allow_session" && reason === "user" && ruleKey !== null) scope.rules.add(ruleKey);
    this.resolved.set(approval_id, { chatId: scope.chatId, turnId: scope.turnId, decision });
    if (this.resolved.size > MAX_RESOLVED) this.resolved.delete(this.resolved.keys().next().value!);
    scope.notify({ kind: "tool_approval_resolved", payload: {
      approval_id, request_id, chat_id, turn_id, tool_name, summary, rule_key, decision, reason,
    } }, this.hasPendingTurn(scope.turnId));
    return decision;
  }
}
