import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { redactJson, redactText, type JsonValue } from "../core/redact.ts";
import { asObject, type JsonObject } from "./cli-process.ts";
import type {
  ApprovalDecision, ApprovalReason, DecideApprovalRequest, ToolApprovalRequest, ToolApprovalResolved,
} from "./contracts.ts";

const MAX_TEXT_LENGTH = 240;
const MAX_RESOLVED = 512;
const MAX_PENDING_PER_TURN = 32;

export function deriveApprovalRule(toolName: string, rawInput: Readonly<JsonObject>): {
  readonly ruleKey: string | null;
  readonly allowSessionSupported: boolean;
} {
  let ruleKey: string | null = null;
  if (toolName === "WebSearch") ruleKey = "WebSearch";
  if (toolName === "WebFetch" && typeof rawInput.url === "string") {
    const url = URL.parse(rawInput.url.trim());
    if (url?.hostname && (url.protocol === "http:" || url.protocol === "https:")) {
      ruleKey = "WebFetch(domain:" + url.hostname.toLowerCase() + ")";
    }
  }
  if (toolName === "Bash") {
    try {
      const cmd = String(rawInput.command ?? "").trim();
      if (cmd && Buffer.byteLength(cmd) <= MAX_TEXT_LENGTH && !/[\r\n;|&\x60><]/u.test(cmd) && !cmd.includes("$(")) {
        ruleKey = "Bash(" + cmd + ")";
      }
    } catch { /* A malformed command cannot grant a session rule. */ }
  }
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
} satisfies Record<Exclude<ApprovalReason, "session_rule">, string>;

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
    const { ruleKey, allowSessionSupported } = deriveApprovalRule(toolName, input);
    const preview = toolName === "Bash" ? input.command : toolName === "WebFetch" ? input.url : toolName === "WebSearch" ? input.query : undefined;
    const summary = this.safeText(typeof preview === "string" && preview
      ? preview : JSON.stringify(redactJson(tool.input as JsonValue, this.secrets)));
    const createdAt = Date.now();
    const payload: ToolApprovalRequest = {
      approval_id: "appr_" + randomUUID(), request_id: this.safeText(tool.requestId),
      chat_id: scope.chatId, turn_id: scope.turnId,
      tool_name: this.safeText(toolName), display_name: this.safeText(tool.displayName || toolName), summary,
      description: this.safeText(tool.description) || null, decision_reason: this.safeText(tool.decisionReason) || null,
      rule_key: ruleKey === null ? null : this.safeText(ruleKey), allow_session_supported: allowSessionSupported,
      created_at: createdAt, expires_at: createdAt + scope.timeoutMs,
    };
    if (ruleKey !== null && scope.rules.has(ruleKey)) {
      this.finish({ payload, scope, ruleKey }, "allow_session", "session_rule");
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

  decide(input: DecideApprovalRequest, enabled: () => boolean): {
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
    if (!enabled()) {
      this.downgrade();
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

  downgrade(): void {
    for (const entry of this.pending.values()) this.finish(entry, "deny", "mode_downgrade");
  }

  private finish(entry: PendingApproval, decision: ApprovalDecision, reason: ApprovalReason, message?: string): ApprovalDecision {
    const { scope, ruleKey, payload: { approval_id, request_id, chat_id, turn_id, tool_name, summary, rule_key } } = entry;
    this.pending.delete(approval_id);
    clearTimeout(entry.timer);
    if (reason !== "cancelled" && reason !== "process_exit") {
      const denial = decision === "deny" && reason !== "session_rule" ? message || DENIAL_MESSAGES[reason] : undefined;
      if (!scope.respond(decision, denial)) { decision = "deny"; reason = "process_exit"; }
    }
    if (decision === "allow_session" && ruleKey !== null) scope.rules.add(ruleKey);
    this.resolved.set(approval_id, { chatId: scope.chatId, turnId: scope.turnId, decision });
    if (this.resolved.size > MAX_RESOLVED) this.resolved.delete(this.resolved.keys().next().value!);
    scope.notify({ kind: "tool_approval_resolved", payload: {
      approval_id, request_id, chat_id, turn_id, tool_name, summary, rule_key, decision, reason,
    } }, this.hasPendingTurn(scope.turnId));
    return decision;
  }
}
