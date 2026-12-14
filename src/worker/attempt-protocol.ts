import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync,
  readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { redactText } from "../core/redact.ts";

export const ATTEMPT_PROTOCOL_VERSION = 1 as const;
export const MAX_EVENT_FILE_BYTES = 64 * 1024;
export const MAX_EVENTS_PER_ATTEMPT = 50;

const MAX_PTY_INLINE_TEXT = 1_500;
const MAX_PTY_INLINE_FIELD = 256;
const EVENT_FILE_PATTERN = /^ev\.([A-Za-z0-9_-]{8,64})\.json$/u;
const IDENTITY_PATTERN = /^\d+:\d+:-?\d+$/u;
const CONTROL_AND_BIDI_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const LINE_AND_TAB_CHARS = /[\r\n\t\u2028\u2029]+/gu;

const attemptPathSchema = z.string().min(1).max(4096)
  .regex(/^[^\x00-\x1f\x7f]+$/u, "Attempt path must not contain control characters")
  .refine(isAbsolute, "Attempt path must be absolute");

export const EventIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u, "Invalid event_id format");
export const WorkerEventKindSchema = z.enum(["done", "question", "escalation"]);
export const WorkerAnswerStatusSchema = z.enum(["answered", "rejected", "dismissed"]);

export const WorkerEventWireSchema = z.object({
  protocol_version: z.literal(ATTEMPT_PROTOCOL_VERSION),
  event_id: EventIdSchema,
  seq: z.number().int().safe().min(1),
  kind: WorkerEventKindSchema,
  text: z.string().max(60_000),
  choices: z.array(z.string().trim().min(1).max(256)).max(20).readonly().optional(),
  allow_text: z.boolean().optional(),
  diff_summary: z.string().max(32_000).optional(),
}).strict();

export const WorkerAnswerWireSchema = z.object({
  protocol_version: z.literal(ATTEMPT_PROTOCOL_VERSION),
  event_id: EventIdSchema,
  status: WorkerAnswerStatusSchema,
  choice: z.string().optional(),
  text: z.string().max(8_000).optional(),
  reason: z.string().max(500).optional(),
  answered_by: z.string().max(128).optional(),
  answered_at: z.number().int().safe().nonnegative(),
}).strict();

export type WorkerEventKind = z.output<typeof WorkerEventKindSchema>;
export type WorkerEventWire = Readonly<z.output<typeof WorkerEventWireSchema>>;
export type WorkerEventWireInput = Readonly<Omit<z.input<typeof WorkerEventWireSchema>, "protocol_version"> & { readonly protocol_version?: 1 }>;
export type WorkerAnswerStatus = z.output<typeof WorkerAnswerStatusSchema>;
export type WorkerAnswerWire = Readonly<z.output<typeof WorkerAnswerWireSchema>>;
export type WorkerAnswerWireInput = Readonly<Omit<z.input<typeof WorkerAnswerWireSchema>, "protocol_version"> & { readonly protocol_version?: 1 }>;

export type RejectedEventCode =
  | "invalid_event_id" | "symlink" | "not_regular_file" | "hardlink" | "invalid_mode"
  | "invalid_uid" | "too_large" | "concurrent_modification" | "invalid_json"
  | "invalid_schema" | "event_id_mismatch" | "limit_exceeded" | "io_error";

export interface ScannedWorkerEvent {
  readonly fileName: string; readonly filePath: string; readonly fileIdentity: string; readonly event: WorkerEventWire;
}
export interface RejectedWorkerEvent {
  readonly fileName: string; readonly eventId: string | null; readonly code: RejectedEventCode; readonly reason: string;
}
export interface ScanWorkerEventsOptions {
  readonly secrets?: readonly string[]; readonly maxEvents?: number;
}
export interface ScanWorkerEventsResult {
  readonly attemptIdentity: string; readonly events: readonly ScannedWorkerEvent[]; readonly rejected: readonly RejectedWorkerEvent[];
}
export interface StageWorkerEventResult { readonly filePath: string; readonly event: WorkerEventWire; }
export interface WriteWorkerAnswerResult { readonly filePath: string; readonly answer: WorkerAnswerWire; }

type FileReadFailure = Readonly<{ readonly code: RejectedEventCode; readonly reason: string }>;
type PrivateFileReadResult =
  | Readonly<{ readonly ok: true; readonly identity: string; readonly rawText: string }>
  | Readonly<{ readonly ok: false; readonly missing: true }>
  | Readonly<{ readonly ok: false; readonly missing: false; readonly failure: FileReadFailure }>;

export function fileIdentity(info: { readonly dev: bigint; readonly ino: bigint; readonly birthtimeNs: bigint }): string {
  return info.dev + ":" + info.ino + ":" + info.birthtimeNs;
}
export function eventFileName(eventId: string): string { return "ev." + EventIdSchema.parse(eventId) + ".json"; }
export function answerFileName(eventId: string): string { return "answer." + EventIdSchema.parse(eventId) + ".json"; }

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("POSIX uid verification is required");
  return uid;
}

function withDefaultVersion(input: unknown): unknown {
  return input !== null && typeof input === "object" && !Array.isArray(input) && !("protocol_version" in input)
    ? { protocol_version: ATTEMPT_PROTOCOL_VERSION, ...input }
    : input;
}

function isPrivateDirectory(info: BigIntStats, uid: number): boolean {
  return info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o777n) === 0o700n && Number(info.uid) === uid;
}

function resolveAttemptDirectory(
  attemptDir: string, expectedIdentity?: string | null,
): Readonly<{ readonly dir: string; readonly identity: string }> {
  const configured = attemptPathSchema.parse(attemptDir);
  const uid = currentUid();
  const initialInfo = lstatSync(configured, { bigint: true });
  if (!isPrivateDirectory(initialInfo, uid)) {
    throw new Error("Expected a private attempt directory (mode 0700, owned by current user)");
  }
  const identity = fileIdentity(initialInfo);
  if (expectedIdentity !== undefined && expectedIdentity !== null && identity !== expectedIdentity) {
    throw new Error("Worker attempt directory identity changed");
  }
  const canonical = attemptPathSchema.parse(realpathSync(configured));
  const canonicalInfo = lstatSync(canonical, { bigint: true });
  if (!isPrivateDirectory(canonicalInfo, uid) || fileIdentity(canonicalInfo) !== identity) {
    throw new Error("Worker attempt directory changed during resolution");
  }
  return Object.freeze({ dir: canonical, identity });
}

export function assertAttemptDirectory(attemptDir: string, expectedIdentity?: string | null): string {
  return resolveAttemptDirectory(attemptDir, expectedIdentity).identity;
}

function unlinkIfPresent(path: string): boolean {
  try { unlinkSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function safeCleanupTemp(dir: string, expectedIdentity: string, tempPath: string): void {
  try {
    const uid = currentUid();
    const info = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (info && isPrivateDirectory(info, uid) && fileIdentity(info) === expectedIdentity) unlinkIfPresent(tempPath);
  } catch { /* Never mask the original write/rename error during temp cleanup. */ }
}

function serializeWithinLimit(value: unknown, label: string): string {
  const payload = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(payload, "utf8") > MAX_EVENT_FILE_BYTES) {
    throw new Error(`${label} exceeds ${MAX_EVENT_FILE_BYTES} byte limit`);
  }
  return payload;
}

function atomicWritePrivateFile(
  dir: string, expectedIdentity: string, tempName: string, targetName: string, payload: string,
): string {
  const targetPath = join(dir, targetName);
  const tempPath = join(dir, tempName);
  const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, payload);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    assertAttemptDirectory(dir, expectedIdentity);
    renameSync(tempPath, targetPath);
    return targetPath;
  } catch (error) {
    safeCleanupTemp(dir, expectedIdentity, tempPath);
    throw error;
  }
}

function readFailure(code: RejectedEventCode, reason: string): PrivateFileReadResult {
  return { ok: false, missing: false, failure: { code, reason } };
}

function readPrivateFile(filePath: string, maxBytes: number): PrivateFileReadResult {
  const uid = currentUid();
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, missing: true };
    if (code === "ELOOP" || code === "EMLINK") return readFailure("symlink", "Refusing to read symbolic link");
    return readFailure("io_error", error instanceof Error ? error.message : String(error));
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) return readFailure("not_regular_file", "Expected a regular file");
    if (before.nlink !== 1n) return readFailure("hardlink", "Refusing hardlinked file (nlink !== 1)");
    if ((before.mode & 0o777n) !== 0o600n) return readFailure("invalid_mode", "Expected file mode 0600");
    if (Number(before.uid) !== uid) return readFailure("invalid_uid", "File uid does not match current user");
    if (before.size > BigInt(maxBytes)) return readFailure("too_large", `File exceeds ${maxBytes} byte limit`);
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
    }
    const after = fstatSync(fd, { bigint: true });
    const identity = fileIdentity(before);
    if (
      BigInt(length) !== before.size || after.size !== before.size
      || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || fileIdentity(after) !== identity
    ) {
      return readFailure("concurrent_modification", "File changed while being read");
    }
    return { ok: true, identity, rawText: buffer.toString("utf8", 0, length) };
  } finally { closeSync(fd); }
}

function redactEventWire(event: WorkerEventWire, secrets: readonly string[]): WorkerEventWire {
  const clean = (value: string) => redactText(value, secrets);
  return Object.freeze({
    protocol_version: event.protocol_version,
    event_id: event.event_id,
    seq: event.seq,
    kind: event.kind,
    text: clean(event.text),
    ...(event.choices === undefined ? {} : { choices: Object.freeze(event.choices.map(clean)) }),
    ...(event.allow_text === undefined ? {} : { allow_text: event.allow_text }),
    ...(event.diff_summary === undefined ? {} : { diff_summary: clean(event.diff_summary) }),
  });
}

function redactAnswerWire(answer: WorkerAnswerWire, secrets: readonly string[]): WorkerAnswerWire {
  const clean = (value: string) => redactText(value, secrets);
  return Object.freeze({
    protocol_version: answer.protocol_version,
    event_id: answer.event_id,
    status: answer.status,
    ...(answer.choice === undefined ? {} : { choice: clean(answer.choice) }),
    ...(answer.text === undefined ? {} : { text: clean(answer.text) }),
    ...(answer.reason === undefined ? {} : { reason: clean(answer.reason) }),
    ...(answer.answered_by === undefined ? {} : { answered_by: clean(answer.answered_by) }),
    answered_at: answer.answered_at,
  });
}

function compareAscii(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function freezeEventWire(event: WorkerEventWire): WorkerEventWire {
  return Object.freeze({
    ...event,
    ...(event.choices === undefined ? {} : { choices: Object.freeze([...event.choices]) }),
  });
}

export function stageWorkerEvent(
  attemptDir: string,
  expectedIdentity: string | null,
  input: WorkerEventWireInput,
  secrets: readonly string[] = [],
): StageWorkerEventResult {
  const parsed = WorkerEventWireSchema.parse(withDefaultVersion(input));
  serializeWithinLimit(parsed, "Worker event");
  const redacted = freezeEventWire(WorkerEventWireSchema.parse(redactEventWire(parsed, secrets)));
  const payload = serializeWithinLimit(redacted, "Worker event");
  const { dir, identity } = resolveAttemptDirectory(attemptDir, expectedIdentity);
  const filePath = atomicWritePrivateFile(
    dir, identity, `ev.${redacted.event_id}.${randomUUID()}.tmp`, eventFileName(redacted.event_id), payload,
  );
  return Object.freeze({ filePath, event: redacted });
}

export function scanWorkerEvents(
  attemptDir: string,
  expectedIdentity: string,
  options: ScanWorkerEventsOptions = {},
): ScanWorkerEventsResult {
  const secrets = options.secrets ?? [];
  const maxEvents = options.maxEvents === undefined
    ? MAX_EVENTS_PER_ATTEMPT
    : z.number().int().min(1).max(MAX_EVENTS_PER_ATTEMPT).parse(options.maxEvents);
  const { dir, identity } = resolveAttemptDirectory(attemptDir, expectedIdentity);
  const candidateNames = readdirSync(dir)
    .filter((name) => name.length >= 8 && name.startsWith("ev.") && name.endsWith(".json"))
    .sort(compareAscii);

  const events: ScannedWorkerEvent[] = [];
  const rejected: RejectedWorkerEvent[] = [];
  const reject = (fileName: string, eventId: string | null, code: RejectedEventCode, reason: string) => {
    rejected.push(Object.freeze({ fileName, eventId, code, reason: redactText(reason, secrets) }));
  };

  for (const [index, fileName] of candidateNames.entries()) {
    const eventId = EVENT_FILE_PATTERN.exec(fileName)?.[1] ?? null;
    if (index >= maxEvents) { reject(fileName, eventId, "limit_exceeded", `Attempt event scan limit (${maxEvents}) exceeded`); continue; }
    if (!eventId) { reject(fileName, null, "invalid_event_id", "Invalid event filename or event_id"); continue; }
    const filePath = join(dir, fileName);
    const read = readPrivateFile(filePath, MAX_EVENT_FILE_BYTES);
    assertAttemptDirectory(dir, identity);
    if (!read.ok) {
      if (!read.missing) reject(fileName, eventId, read.failure.code, read.failure.reason);
      continue;
    }
    let parsedJson: unknown;
    try { parsedJson = JSON.parse(read.rawText); }
    catch { reject(fileName, eventId, "invalid_json", "Invalid JSON payload"); continue; }
    const validated = WorkerEventWireSchema.safeParse(parsedJson);
    if (!validated.success) { reject(fileName, eventId, "invalid_schema", validated.error.issues[0]?.message ?? "Invalid event schema"); continue; }
    if (validated.data.event_id !== eventId) { reject(fileName, eventId, "event_id_mismatch", "Filename event_id does not match payload event_id"); continue; }
    events.push(Object.freeze({ fileName, filePath, fileIdentity: read.identity, event: redactEventWire(validated.data, secrets) }));
  }

  events.sort((a, b) => a.event.seq !== b.event.seq ? a.event.seq - b.event.seq : compareAscii(a.event.event_id, b.event.event_id));
  return Object.freeze({ attemptIdentity: identity, events: Object.freeze(events), rejected: Object.freeze(rejected) });
}

export function consumeWorkerEventFile(
  attemptDir: string, expectedIdentity: string, fileName: string, expectedFileIdentity: string,
): boolean {
  if (!EVENT_FILE_PATTERN.test(fileName)) throw new Error("Invalid worker event file name");
  if (!IDENTITY_PATTERN.test(expectedFileIdentity)) throw new Error("Invalid expected file identity");
  const { dir, identity } = resolveAttemptDirectory(attemptDir, expectedIdentity);
  const uid = currentUid();
  const filePath = join(dir, fileName);
  const info = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!info) return false;
  if (info.isSymbolicLink()) throw new Error("Refusing to consume symbolic link event file");
  if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o777n) !== 0o600n || Number(info.uid) !== uid) {
    throw new Error("Refusing to consume non-private event file");
  }
  if (fileIdentity(info) !== expectedFileIdentity) return false;
  assertAttemptDirectory(dir, identity);
  return unlinkIfPresent(filePath);
}

export function writeWorkerAnswer(
  attemptDir: string,
  expectedIdentity: string,
  answer: WorkerAnswerWireInput,
  secrets: readonly string[] = [],
): WriteWorkerAnswerResult {
  const parsed = WorkerAnswerWireSchema.parse(withDefaultVersion(answer));
  serializeWithinLimit(parsed, "Worker answer");
  const redacted = Object.freeze(WorkerAnswerWireSchema.parse(redactAnswerWire(parsed, secrets)));
  const payload = serializeWithinLimit(redacted, "Worker answer");
  const { dir, identity } = resolveAttemptDirectory(attemptDir, expectedIdentity);
  const filePath = atomicWritePrivateFile(
    dir, identity, `answer.${redacted.event_id}.${randomUUID()}.tmp`, answerFileName(redacted.event_id), payload,
  );
  return Object.freeze({ filePath, answer: redacted });
}

export function readWorkerAnswer(
  attemptDir: string,
  expectedIdentity: string | null,
  eventId: string,
  secrets: readonly string[] = [],
): WorkerAnswerWire | null {
  const validEventId = EventIdSchema.parse(eventId);
  const { dir, identity } = resolveAttemptDirectory(attemptDir, expectedIdentity);
  const read = readPrivateFile(join(dir, answerFileName(validEventId)), MAX_EVENT_FILE_BYTES);
  assertAttemptDirectory(dir, identity);
  if (!read.ok) {
    if (read.missing) return null;
    throw new Error(`Invalid worker answer file (${read.failure.code}): ${read.failure.reason}`);
  }
  const parsed = WorkerAnswerWireSchema.parse(JSON.parse(read.rawText));
  if (parsed.event_id !== validEventId) throw new Error("Worker answer event_id does not match requested event_id");
  return redactAnswerWire(parsed, secrets);
}

function sanitizePtyInline(raw: string, secrets: readonly string[], maxChars: number): string {
  const stripped = stripVTControlCharacters(redactText(raw, secrets))
    .replace(LINE_AND_TAB_CHARS, " ")
    .replace(CONTROL_AND_BIDI_CHARS, "")
    .replace(/ {2,}/gu, " ")
    .trim();
  const clean = redactText(stripped, secrets);
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, "") + "... (truncated)";
}

export function formatPtyAnswerPrompt(
  eventId: string, answer: WorkerAnswerWireInput, secrets: readonly string[] = [],
): string {
  const validEventId = EventIdSchema.parse(eventId);
  const parsed = WorkerAnswerWireSchema.parse(withDefaultVersion(answer));
  if (parsed.event_id !== validEventId) throw new Error("Answer event_id does not match target event_id");
  const parts: string[] = [];
  const push = (label: string, value: string | undefined, max: number) => {
    if (value === undefined) return;
    const clean = sanitizePtyInline(value, secrets, max);
    if (clean) parts.push(`${label}: ${clean}`);
  };
  push("choice", parsed.choice, MAX_PTY_INLINE_FIELD);
  push("text", parsed.text, MAX_PTY_INLINE_TEXT);
  push("reason", parsed.reason, MAX_PTY_INLINE_FIELD);
  push("by", parsed.answered_by, 64);
  parts.push(`Fallback: hc-bot reply read-answer ${validEventId}`);
  return `[Herdr answer event=${validEventId} status=${parsed.status}] ${parts.join(" | ")}`;
}
