import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { ChatLedger } from "../core/db.ts";
import { redactText } from "../core/redact.ts";
import { ensureWorkerStorage, fileIdentity, readWorkerAttempt } from "./dispatcher.ts";
import { terminalFingerprint } from "./instance-guard.ts";

const replySchema = z.object({
  text: z.string().max(128_000),
  choices: z.array(z.string().trim().min(1).max(256)).max(20).readonly().optional(),
  quiet: z.boolean().optional(),
  diff_summary: z.string().max(32_000).optional(),
}).strict();
const stagedSchema = replySchema.extend({ created_at: z.number().int().safe().nonnegative().optional() });
const attemptPath = z.string().max(4096).regex(/^[^\x00-\x1f\x7f]+$/u).refine(isAbsolute);
const consumeInput = z.object({
  workId: z.string().uuid(), terminalId: z.string().regex(/^t[0-9a-z]+$/u), secrets: z.array(z.string()).readonly().optional(),
}).strict();
const maxFileBytes = 1024 * 1024;
type Reply = Readonly<z.output<typeof replySchema>>;

function privateAttempt(path: string): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || (info.mode & 0o777n) !== 0o700n || Number(info.uid) !== process.getuid?.()) {
    throw new Error("Expected a private attempt directory");
  }
  return fileIdentity(info);
}

function assertAttempt(path: string, identity: string | null): void {
  if (privateAttempt(path) !== identity) throw new Error("Worker attempt directory changed");
}

function unlinkIfPresent(path: string): void {
  try { unlinkSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function stageWorkerReply(input: z.input<typeof replySchema>, env: NodeJS.ProcessEnv = process.env): string {
  const payload = JSON.stringify(replySchema.parse(input)) + "\n";
  if (Buffer.byteLength(payload) > maxFileBytes) throw new Error("Worker reply is too large");
  const configured = attemptPath.parse(env.HC_BOT_ATTEMPT_DIR);
  const identity = privateAttempt(configured);
  const dir = realpathSync(configured);
  assertAttempt(dir, identity);
  const path = join(dir, "reply.json");
  const temp = join(dir, "reply." + randomUUID() + ".tmp");
  const file = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(file, 0o600);
      writeFileSync(file, payload);
      fsyncSync(file);
    } finally { closeSync(file); }
    assertAttempt(dir, identity);
    renameSync(temp, path);
    return path;
  } catch (error) {
    if (lstatSync(dir, { bigint: true, throwIfNoEntry: false })?.isDirectory() && privateAttempt(dir) === identity) {
      unlinkIfPresent(temp);
    }
    throw error;
  }
}

function readStagedReply(path: string): { readonly identity: string; readonly reply: Reply } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o777n) !== 0o600n || Number(info.uid) !== process.getuid?.()) {
      throw new Error("Expected a private regular Worker reply file");
    }
    if (info.size > BigInt(maxFileBytes)) throw new Error("Worker reply is too large");
    const data = Buffer.alloc(Number(info.size) + 1);
    const length = readSync(fd, data, 0, data.length, 0);
    const after = fstatSync(fd, { bigint: true });
    if (BigInt(length) !== info.size || after.ctimeNs !== info.ctimeNs || after.size !== info.size) {
      throw new Error("Worker reply changed while being read");
    }
    const { created_at: _createdAt, ...reply } = stagedSchema.parse(JSON.parse(data.toString("utf8", 0, length)));
    return { identity: fileIdentity(info), reply };
  } finally { closeSync(fd); }
}

export function consumeWorkerReply(db: Database, value: z.input<typeof consumeInput>): Reply | null {
  const { workId, terminalId, secrets = [] } = consumeInput.parse(value);
  ensureWorkerStorage(db);
  const consumed = db.transaction(() => {
    const work = readWorkerAttempt(db, workId);
    if (!work?.fingerprint_json || work.terminal_id !== terminalId || work.current !== 1 || work.closed_at !== null) return null;
    const bound = terminalFingerprint.parse(JSON.parse(work.fingerprint_json));
    if (bound.terminal_id !== terminalId) return null;
    const path = join(work.attempt_path, "reply.json");
    assertAttempt(work.attempt_path, work.attempt_identity);
    const staged = readStagedReply(path);
    if (!staged) return null;
    assertAttempt(work.attempt_path, work.attempt_identity);
    const file = { path, identity: staged.identity, attemptDir: work.attempt_path, attemptIdentity: work.attempt_identity };
    if (work.reply_identity !== null) return { ...file, reply: null };

    const clean = (text: string) => redactText(text, secrets);
    const { text, choices, quiet, diff_summary } = staged.reply;
    const reply: Reply = {
      text: clean(text), ...(choices === undefined ? {} : { choices: choices.map(clean) }),
      ...(quiet === undefined ? {} : { quiet }), ...(diff_summary === undefined ? {} : { diff_summary: clean(diff_summary) }),
    };
    const now = Date.now();
    const needsYou = Boolean(reply.choices?.length);
    const status = needsYou ? "needs_you" : "done";
    const payload = {
      ...reply, work_id: workId, terminal_id: bound.terminal_id, status, needs_you: needsYou,
      title: "Worker", summary: reply.text, human_kept: work.human_kept === 1,
    };
    db.run("INSERT INTO bot_items(item_id, chat_id, kind, status, title, payload_json, mail_state, created_at, updated_at) " +
      "VALUES (?, ?, 'task', ?, 'Worker', ?, ?, ?, ?)", workId, work.chat_id, status, JSON.stringify(payload),
    quiet ? "sent" : "owed", now, now);
    new ChatLedger(db, () => now).appendEvent({ chatId: work.chat_id, kind: "worker_card", payload });
    db.run("UPDATE bot_worker_attempts SET reply_identity = ? WHERE work_id = ?", staged.identity, workId);
    return { ...file, reply };
  }).immediate();
  if (!consumed) return null;
  assertAttempt(consumed.attemptDir, consumed.attemptIdentity);
  const current = lstatSync(consumed.path, { bigint: true, throwIfNoEntry: false });
  if (current && fileIdentity(current) === consumed.identity) unlinkIfPresent(consumed.path);
  return consumed.reply;
}
