import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { HcCommandError } from "../core/hc-client.ts";
import type { HcClient, HcCoreSession, HcTerminal } from "../core/hc-client.ts";

export const workerAgent = z.enum(["claude", "claude-carbon", "codex", "agy"]);
type WorkerAgent = z.infer<typeof workerAgent>;
export const attemptLabel = "bot_attempt";
const id = z.string().min(1).max(512);

export const terminalFingerprint = z.object({
  host_id: id,
  core_session_id: id,
  terminal_id: z.string().regex(/^t[0-9a-z]+$/u),
  instance_id: id,
  native_session_id: id.nullable(),
  created_ms: z.number().int().safe().nonnegative(),
  expected_app: workerAgent,
  identity: z.string(),
  terminal_name: z.string().regex(/^bot-[0-9a-f]{28}$/u),
  attempt_id: z.string().uuid(),
}).readonly();

export type TerminalFingerprint = z.infer<typeof terminalFingerprint>;
type StaleReason = "host_changed" | "core_session_changed" | "terminal_changed" | "created_ms_changed" |
  "identity_changed" | "instance_changed" | "native_session_changed" | "terminal_not_live" | "terminal_missing" |
  "shell_foreground" | "app_changed" | "app_unconfirmed";

export type GuardResult =
  | { readonly status: "ok"; readonly terminal: HcTerminal }
  | { readonly status: "stale_session"; readonly reason: StaleReason }
  | { readonly status: "unavailable" };

const claudeApps = ["claude", "claude-carbon", "claude-code", "claude code", "claude.exe"];
const appNames: Readonly<Record<WorkerAgent, readonly string[]>> = {
  claude: claudeApps,
  "claude-carbon": claudeApps,
  codex: ["codex", "codex-cli", "codex.exe"],
  agy: ["agy", "antigravity", "antigravity-cli"],
};
const shells = /^(?:zsh|bash|sh|fish|dash|ksh|csh|tcsh|nu)$/u;
const launchers = new Set(["bun", "hc-bot-wrap", "hc-bot-wrap.ts"]);
const python = /^python(?:\d+(?:\.\d+)?)?$/u;
const programName = (name: string) => basename(name.trim().toLowerCase()).replace(/^-/u, "");

function foregroundIsAgentWrapper(expected: WorkerAgent, name: string, argv: unknown): boolean {
  const isPython = python.test(name);
  if ((!isPython && !shells.test(name)) || !Array.isArray(argv) ||
    typeof argv[0] !== "string" || programName(argv[0]) !== name) return false;
  let scriptIndex = 1;
  if (isPython) {
    // These Python options take no value. In particular, -c and -m do not identify a script.
    while (typeof argv[scriptIndex] === "string" && /^-[BEIOPqsu]+$/u.test(argv[scriptIndex])) scriptIndex++;
  }
  const script = argv[scriptIndex];
  if (typeof script !== "string" || !isAbsolute(script)) return false;
  const target = programName(script);
  if (expected === "codex") return isPython && target === "codex.py";
  if (expected === "claude" || expected === "claude-carbon") return target === "claude-carbon";
  return appNames.agy.includes(target);
}

export function agentMismatch(expected: WorkerAgent, terminal: HcTerminal,
  phase: "live" | "starting" = "live"): StaleReason | "starting" | undefined {
  if (terminal.state !== "live") return "terminal_not_live";
  const status = typeof terminal.status === "object" ? terminal.status : undefined;
  if (phase === "starting" && status?.state === "blocked") return "starting";
  const foreground = programName(terminal.foreground?.name ?? "");
  const app = status?.app;
  const expectedNames = appNames[expected];
  const wrapper = foregroundIsAgentWrapper(expected, foreground, terminal.foreground?.argv);
  if (shells.test(foreground) && !wrapper) return phase === "starting" ? "starting" : "shell_foreground";
  if (app && !expectedNames.includes(programName(app))) return "app_changed";
  // Agy renders its TUI after its foreground name appears; wait for an explicit app report before sending input.
  const foregroundConfirmsReady = expectedNames.includes(foreground) && !(phase === "starting" && expected === "agy");
  if (foreground && !launchers.has(foreground) && (app || foregroundConfirmsReady || (phase === "live" && wrapper))) return;
  // A launcher can be visible before the agent has announced itself and can accept input.
  return phase === "starting" ? "starting" : "app_unconfirmed";
}

export function bindTerminalInstance(core: HcCoreSession, terminal: HcTerminal, input: {
  readonly terminalName: string; readonly attemptId: string; readonly agent: WorkerAgent;
}): TerminalFingerprint {
  if (terminal.name !== input.terminalName || terminal.labels?.[attemptLabel] !== input.attemptId) {
    throw new Error("The launched terminal does not match its reserved attempt");
  }
  return terminalFingerprint.parse({
    host_id: core.hostId, core_session_id: core.coreSessionId, terminal_id: terminal.address,
    instance_id: terminal.instance_id ?? input.attemptId, native_session_id: terminal.native_session_id ?? null,
    created_ms: terminal.created_ms, expected_app: input.agent, identity: terminal.identity, terminal_name: input.terminalName,
    attempt_id: input.attemptId,
  });
}

export function fingerprintMismatch(binding: TerminalFingerprint, terminal: HcTerminal): StaleReason | undefined {
  if (terminal.address !== binding.terminal_id || terminal.name !== binding.terminal_name) return "terminal_changed";
  if (terminal.created_ms !== binding.created_ms) return "created_ms_changed";
  if (terminal.identity !== binding.identity) return "identity_changed";
  if (terminal.labels?.[attemptLabel] !== binding.attempt_id || (terminal.instance_id ?? binding.attempt_id) !== binding.instance_id) {
    return "instance_changed";
  }
  if ((terminal.native_session_id ?? null) !== binding.native_session_id) return "native_session_changed";
}

function coreMismatch(binding: TerminalFingerprint, core: HcCoreSession): StaleReason | undefined {
  if (core.hostId !== binding.host_id) return "host_changed";
  if (core.coreSessionId !== binding.core_session_id) return "core_session_changed";
}

export async function inspectTerminalInstance(hc: Pick<HcClient, "get" | "coreSession">, binding: TerminalFingerprint,
  phase: "live" | "starting" | "reap-finished" = "live"): Promise<GuardResult> {
  try {
    const before = coreMismatch(binding, await hc.coreSession());
    if (before) return { status: "stale_session", reason: before };
    const terminal = await hc.get(binding.terminal_id);
    const mismatch = coreMismatch(binding, await hc.coreSession()) ?? fingerprintMismatch(binding, terminal);
    if (mismatch) return { status: "stale_session", reason: mismatch };

    // Only the reaper that issued a guarded kill may subsequently remove its finished terminal.
    if (phase === "reap-finished") return terminal.state === "finished" ? { status: "ok", terminal } : { status: "unavailable" };
    const reason = agentMismatch(binding.expected_app, terminal, phase);
    if (!reason) return { status: "ok", terminal };
    if (reason === "starting") return { status: "unavailable" };
    return { status: "stale_session", reason };
  } catch (error) {
    if (error instanceof HcCommandError && error.kind === "not_found") {
      return { status: "stale_session", reason: "terminal_missing" };
    }
    return { status: "unavailable" };
  }
}
