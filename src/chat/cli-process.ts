import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { redactText } from "../core/redact.ts";

export type JsonObject = Record<string, unknown>;

export interface CliProcessOptions {
  readonly botId?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly secrets?: readonly string[];
}

export const STDERR_TAIL_BYTES = 4096;
const TERMINATION_GRACE_MS = 300;
const terminatingChildren = new WeakSet<ChildProcessWithoutNullStreams>();

export function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

export function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJsonLine(line: string): JsonObject | undefined {
  if (!line.trimStart().startsWith("{")) return;
  try { return asObject(JSON.parse(line)); } catch { return; }
}

export async function* readJsonLines(stdout: Readable): AsyncIterable<JsonObject> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for await (const chunk of stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const frame = parseJsonLine(line);
      if (frame) yield frame;
    }
  }
  const frame = parseJsonLine(buffer + decoder.decode());
  if (frame) yield frame;
}

export function spawnCliProcess(binary: string, args: readonly string[], options: CliProcessOptions): ChildProcessWithoutNullStreams {
  const { botId = "main" } = options;
  return spawn(binary, args, {
    cwd: options.cwd, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
    env: botId === "main" ? options.env && { ...process.env, ...options.env } : options.env ?? {},
  });
}

export function killProcessTree(child: ChildProcessWithoutNullStreams, reportError?: (error: unknown) => void): void {
  if (terminatingChildren.has(child)) return;
  terminatingChildren.add(child);
  const group = child.pid !== undefined && process.platform !== "win32" ? -child.pid : undefined;
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH";
  const send = (signal: NodeJS.Signals) => {
    if (group !== undefined) {
      try { process.kill(group, signal); return; } catch { /* Fall back to the leader if the group is unavailable. */ }
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill(signal); } catch (error) { if (!missing(error)) reportError?.(error); }
  };
  const deadline = setTimeout(() => {
    child.removeListener("close", cancelIfExited);
    send("SIGKILL");
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  }, TERMINATION_GRACE_MS);
  const cancelIfExited = () => {
    // The leader can close while other processes in the group are still running.
    if (group !== undefined) {
      try { process.kill(group, 0); return; } catch (error) { if (!missing(error)) return; }
    }
    clearTimeout(deadline);
  };
  child.once("close", cancelIfExited);
  send("SIGTERM");
}

export class JsonLineProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly queue: JsonObject[] = [];
  private waiter: ((frame: JsonObject | null) => void) | null = null;
  private decoder = new TextDecoder("utf-8");
  private buffer = "";
  private stderrTail = Buffer.alloc(0);
  private closed = false;
  private stopping = false;
  private ioError: Error | undefined;
  private exitInfo: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null = null;
  private readonly onClosedCallbacks = new Set<() => void>();

  constructor(
    readonly binary: string,
    readonly args: readonly string[],
    options: CliProcessOptions,
  ) {
    this.child = spawnCliProcess(binary, args, options);
    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      const tail = chunk.subarray(-STDERR_TAIL_BYTES);
      const keepFrom = Math.min(this.stderrTail.length, Math.max(0, this.stderrTail.length + tail.length - STDERR_TAIL_BYTES));
      this.stderrTail = Buffer.concat([this.stderrTail.subarray(keepFrom), tail]);
    });
    this.child.on("error", (err) => this.fail(this.stopping ? "could not stop CLI" : "spawn failed", err));
    this.child.stdin.on("error", (err) => this.fail("stdin failed", err));
    this.child.stderr.on("error", (err) => this.fail("stderr failed", err));
    this.child.once("close", (code, signal) => {
      this.flushTail();
      this.closed = true;
      this.exitInfo = { code, signal };
      const wake = this.waiter;
      this.waiter = null;
      wake?.(null);
      for (const cb of this.onClosedCallbacks) cb();
      this.onClosedCallbacks.clear();
    });
  }

  get alive(): boolean {
    return !this.closed && !this.stopping && !this.ioError && this.child.exitCode === null && this.child.signalCode === null;
  }

  get failure(): Error | undefined {
    return this.ioError;
  }

  get exit(): { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null {
    return this.exitInfo;
  }

  onClose(cb: () => void): void {
    if (this.closed) { cb(); return; }
    this.onClosedCallbacks.add(cb);
  }

  resetTurnDiagnostics(): void {
    this.stderrTail = Buffer.alloc(0);
  }

  formatError(provider: string, err: unknown, secrets?: readonly string[]): Error {
    const detail = stripVTControlCharacters(this.stderrTail.toString("utf8")).trim();
    const message = errorMessage(this.ioError ?? err) + (detail ? "\n" + detail : "");
    return new Error(provider + ": " + redactText(message, secrets));
  }

  writeLine(line: string, onSubmit?: () => void): void {
    if (!this.alive || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw this.ioError ?? new Error("CLI session is closed");
    }
    onSubmit?.();
    this.child.stdin.write(line.endsWith("\n") ? line : line + "\n", "utf8");
  }

  drainBufferedFrames(handler: (frame: JsonObject) => void): void {
    while (this.queue.length > 0) {
      handler(this.queue.shift()!);
    }
  }

  nextFrame(signal?: AbortSignal): Promise<JsonObject | null> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.stopping) return Promise.resolve(null);
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    if (this.closed || this.ioError) return Promise.resolve(null);
    return new Promise<JsonObject | null>((resolve, reject) => {
      const onAbort = () => {
        if (this.waiter === finish) this.waiter = null;
        reject(signal!.reason);
      };
      const finish = (frame: JsonObject | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(frame);
      };
      this.waiter = finish;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  dispose(): void {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    killProcessTree(this.child);
    const wake = this.waiter;
    this.waiter = null;
    wake?.(null);
  }

  private pushLine(line: string): void {
    if (this.stopping) return;
    const parsed = parseJsonLine(line);
    if (!parsed) return;
    if (this.waiter) {
      const wake = this.waiter;
      this.waiter = null;
      wake(parsed);
    } else {
      this.queue.push(parsed);
    }
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this.pushLine(line);
  }

  private flushTail(): void {
    const tail = this.buffer + this.decoder.decode();
    this.buffer = "";
    if (tail) this.pushLine(tail);
  }

  private fail(where: string, err: Error): void {
    this.ioError ??= new Error(where + ": " + err.message);
    this.dispose();
  }
}
