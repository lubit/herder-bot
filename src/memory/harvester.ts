import type { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { spacePolicySchema } from "../core/config.ts";
import { HcClient } from "../core/hc-client.ts";
import type { HcTerminal } from "../core/hc-client.ts";
import { redactText } from "../core/redact.ts";
import { distillEpisode } from "./distiller.ts";
export { startHookListener } from "./backfill.ts";

const harness = z.enum(["claude", "codex", "antigravity", "shell"]);
const value = z.string().min(1).max(4096).refine((text) => !text.includes("\0"));
const sourceSchema = z.object({
  harness, path: value, hostId: value.optional(), spaceId: value.optional(), terminalId: value.optional(),
  instanceId: value.optional(), nativeSessionId: value.optional(), cwd: value.optional(), repoSlug: value.optional(),
});
type Source = z.infer<typeof sourceSchema>;
export type TranscriptSource = Readonly<z.input<typeof sourceSchema>>;
const dataSchema = z.object({
  type: value.optional(), kind: value.optional(), role: value.optional(), author: value.optional(),
  id: value.optional(), sessionId: value.optional(), session_id: value.optional(), native_session_id: value.optional(),
  cwd: value.optional(), spaceId: value.optional(), space_id: value.optional(), repo_slug: value.optional(),
  content: z.unknown(), parts: z.unknown(), message: z.unknown(), text: z.unknown(),
  interrupted: z.boolean().optional(), timestamp: z.union([z.string(), z.number()]).optional(),
  exit_code: z.number().int().optional(), test_exit_code: z.number().int().optional(),
});
const transcriptSchema = dataSchema.extend({ payload: z.unknown() });
const textPart = z.object({ type: value.optional(), text: z.string().optional() });
const messageSchema = z.object({ role: value.optional(), content: z.unknown(), parts: z.unknown(), text: z.unknown() });
const testExit = z.number().int().optional();
const hookSchema = z.object({
  harness, terminalId: value.optional(),
  payload: z.object({
    transcript_path: value.optional(), transcriptPath: value.optional(), agent_transcript_path: value.optional(),
    session_id: value.optional(), sessionId: value.optional(), hook_event_name: value.optional(), hookEventName: value.optional(),
    cwd: value.optional(), space_id: value.optional(), spaceId: value.optional(), previous_head: value.optional(),
    terminal_id: value.optional(), instance_id: value.optional(), host_id: value.optional(), test_exit_code: testExit,
  }),
});
export type HookEvent = Readonly<z.input<typeof hookSchema>>;

function parseLine(text: string) {
  try {
    const parsed = transcriptSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.flatMap((part) => {
    if (typeof part === "string") return [part];
    const data = textPart.safeParse(part);
    return data.success && (!data.data.type || /^(?:input_|output_)?text$/.test(data.data.type)) && data.data.text
      ? [data.data.text] : [];
  }).join("\n");
  const lump = messageSchema.safeParse(content);
  return lump.success ? messageText(lump.data.parts ?? lump.data.content ?? lump.data.text) : "";
}

function normalizeLine(data: z.infer<typeof transcriptSchema>, agent: Source["harness"]) {
  const wrapper = dataSchema.safeParse(data.payload);
  const payload = agent === "codex" && wrapper.success ? wrapper.data : data;
  const type = payload.type ?? payload.kind ?? "";
  const envelope = messageSchema.safeParse(payload.message);
  const message = envelope.success ? envelope.data : payload;
  const role = message.role ?? payload.role ?? payload.author ?? type;
  const content = messageText(message.content ?? message.parts ?? message.text ?? payload.message);
  const interrupt = payload.interrupted === true || /^(?:interrupt(?:ed)?|user_interrupt|turn_aborted|turn_interrupted)$/i.test(type)
    || /^(?:\[Request interrupted by user|<turn_aborted>)/.test(content.trimStart());
  const origin = agent === "codex" ? data.type : undefined;
  const speaker = /^(?:user|human|user_message)$/i.test(role) ? "user"
    : /^(?:assistant|model|agent|agent_message|assistant_message)$/i.test(role) ? "assistant" : undefined;
  const timestamp = payload.timestamp ?? data.timestamp;
  const ms = typeof timestamp === "number" ? timestamp : timestamp ? Date.parse(timestamp) : NaN;
  return {
    cwd: payload.cwd ?? data.cwd, spaceId: payload.space_id ?? payload.spaceId ?? data.space_id ?? data.spaceId,
    repoSlug: payload.repo_slug ?? data.repo_slug,
    nativeSessionId: payload.native_session_id ?? payload.sessionId ?? payload.session_id
      ?? (data.type === "session_meta" ? payload.id : undefined),
    testExitCode: payload.test_exit_code ?? (type === "test_result" ? payload.exit_code : undefined),
    interrupt, origin, role: interrupt ? undefined : speaker, text: content,
    timestamp: Number.isSafeInteger(ms) && ms >= 0 && ms < Date.UTC(10000, 0, 1) ? ms : undefined,
  };
}

const correction = /(?:不要|别改|别再|不对|错了|应该用|应当用|按.{0,40}(?:规范|约定)|\bactually[, ]|\bdon['’]t\b|\bdo not\b|\binstead\b|\byou should use\b|\bno[,!])/iu;
type RecordKind = "user_message" | "assistant_message" | "user_correction";
interface RecordRow { readonly byte_offset: number; readonly kind: RecordKind; readonly text: string; readonly created_at: number }
const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const keys = (values: readonly unknown[]) => digest(JSON.stringify(values));
const errno = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;

interface Cursor {
  readonly inode_gen: string;
  readonly byte_offset: number;
  readonly file_identity: string;
  readonly sample_hash: string;
  readonly metadata_hash: string;
  readonly user_interrupted: number;
  readonly last_message_hash: string | null;
  readonly last_message_origin: string | null;
  readonly cwd: string | null;
  readonly space_id: string | null;
  readonly repo_slug: string | null;
  readonly native_session_id: string | null;
  readonly test_exit_code: number | null;
  readonly git_baseline: string | null;
  readonly git_evidence_json: string | null;
  readonly materialize_pending: number; // 0: clean, 1: open session, 2: finalized work awaiting Git
}

export interface TailResult {
  readonly sourceId: string;
  readonly inodeGen: string | null;
  readonly byteOffset: number;
  readonly imported: number;
  readonly skipped: boolean;
}
export interface TailOptions {
  readonly finalize?: boolean;
  readonly sessionStart?: boolean;
  readonly previousHead?: string;
  readonly testExitCode?: number;
}
const tailOptions = z.object({ finalize: z.boolean().optional(), sessionStart: z.boolean().optional(),
  previousHead: value.optional(), testExitCode: testExit });

const runFile = promisify(execFile);
const gitEvidenceSchema = z.object({
  head: z.string().nullable(), status: z.array(z.string()), commits: z.array(z.string()),
  verifiedLevel: z.enum(["verified", "pitfall", "unverified"]), testExitCode: z.number().int().optional(),
});
export type GitEvidence = Readonly<z.infer<typeof gitEvidenceSchema>>;
const headPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export async function readGitEvidence(cwd: string, input: { readonly previousHead?: string; readonly testExitCode?: number;
  readonly secrets?: readonly string[] } = {}): Promise<GitEvidence> {
  const { previousHead, testExitCode, secrets } = z.object({ previousHead: value.optional(), testExitCode: testExit,
    secrets: z.array(z.string()).readonly().optional() }).parse(input);
  const path = value.parse(cwd);
  const git = async (...args: string[]) => {
    try {
      return (await runFile("git", ["--no-optional-locks", "-C", path, "-c", "core.fsmonitor=false", ...args],
        { timeout: 2500, maxBuffer: 1024 * 1024,
          env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
            GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } })).stdout.trimEnd();
    } catch { return ""; }
  };
  const [revision, status] = await Promise.all([git("rev-parse", "--verify", "HEAD"), git("status", "--short", "--ignore-submodules")]);
  const head = headPattern.test(revision) ? revision : null;
  const range = head && previousHead && headPattern.test(previousHead) && previousHead !== head ? previousHead + ".." + head : null;
  const log = range ? await git("log", "--max-count=25", "--format=%H %s", range, "--") : "";
  const lines = (text: string) => text ? text.split("\n").map((item) => redactText(item, secrets)) : [];
  const commits = lines(log);
  const verifiedLevel = testExitCode !== undefined && testExitCode !== 0 ? "pitfall"
    : testExitCode === 0 || commits.length ? "verified" : "unverified";
  return { head, status: lines(status), commits, verifiedLevel, testExitCode };
}

const CHUNK = 64 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
async function* readLines(file: FileHandle, offset: number, size: number, finalize: boolean) {
  let position = offset;
  let start = offset;
  let bytes = Buffer.alloc(0);
  let oversized = false;
  const chunk = Buffer.alloc(CHUNK);
  while (position < size) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(CHUNK, size - position), position);
    if (!bytesRead) return;
    for (let first = 0; first < bytesRead;) {
      const newline = chunk.subarray(0, bytesRead).indexOf(10, first);
      const end = newline === -1 ? bytesRead : newline;
      oversized ||= bytes.length + end - first > MAX_LINE;
      if (!oversized) bytes = Buffer.concat([bytes, chunk.subarray(first, end)]);
      first = end + 1;
      if (newline === -1) continue;
      const next = position + first;
      yield { start, next, data: oversized ? undefined : parseLine(bytes.toString("utf8")) };
      start = next;
      bytes = Buffer.alloc(0);
      oversized = false;
    }
    position += bytesRead;
  }
  if (finalize && !oversized && bytes.length > 0) {
    const data = parseLine(bytes.toString("utf8"));
    if (data) yield { start, next: position, data };
  }
}

async function sample(file: FileHandle, offset: number): Promise<string> {
  const length = Math.min(offset, 256);
  const first = Buffer.alloc(length);
  const last = Buffer.alloc(length);
  await file.read(first, 0, length, 0);
  if (offset > length) await file.read(last, 0, length, offset - length);
  return digest(Buffer.concat([first, last]));
}

const optionsSchema = z.object({
  hostId: value.default(hostname), memoryDir: value.optional(), secrets: z.array(z.string().min(1)).readonly().default([]),
  spaces: z.record(spacePolicySchema).default({}),
});

export class Harvester {
  private readonly options: z.infer<typeof optionsSchema>;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: Database, options: z.input<typeof optionsSchema> = {},
    private readonly hc: Pick<HcClient, "get"> = new HcClient()) {
    this.options = optionsSchema.parse(options);
  }

  tail(input: TranscriptSource, params: TailOptions = {}): Promise<TailResult> {
    const result = this.pending.then(() => this.read(sourceSchema.parse(input), tailOptions.parse(params)));
    this.pending = result.catch(() => undefined);
    return result;
  }

  async observeTerminal(source: TranscriptSource, terminal: HcTerminal | null): Promise<TailResult> {
    const status = typeof terminal?.status === "string" ? terminal.status : terminal?.status?.state;
    const working = status === "working" && terminal?.state !== "finished";
    const finalize = terminal === null || terminal.state === "finished" || status === "done" || status === "idle";
    return this.tail({ ...source, terminalId: terminal?.address ?? source.terminalId, cwd: terminal?.cwd ?? source.cwd,
      spaceId: terminal?.labels?.["herdr.space"] ?? terminal?.labels?.space_id ?? source.spaceId },
    { sessionStart: working, finalize });
  }

  async handleHook(input: HookEvent): Promise<readonly TailResult[]> {
    const { harness: agent, payload, terminalId } = hookSchema.parse(input);
    const name = (payload.hook_event_name ?? payload.hookEventName ?? "").toLowerCase().replace(/[-_]/g, "");
    const terminalAddress = terminalId ?? payload.terminal_id;
    const explicitSpace = payload.space_id ?? payload.spaceId;
    const terminal = terminalAddress && !explicitSpace ? await this.hc.get(terminalAddress).catch(() => undefined) : undefined;
    const spaceId = explicitSpace ?? terminal?.labels?.["herdr.space"] ?? terminal?.labels?.space_id;
    const machine = terminalAddress?.match(/^([^/]+)\/[^/]+$/)?.[1];
    const result = (path: string, child: boolean) => this.tail({ harness: agent, path, cwd: payload.cwd ?? terminal?.cwd ?? undefined,
      hostId: payload.host_id ?? machine, terminalId: terminalAddress, instanceId: payload.instance_id,
      spaceId, nativeSessionId: child ? undefined : payload.session_id ?? payload.sessionId },
    { finalize: child || /^(?:stop|sessionend|taskcomplete|turncomplete|done|idle|close)$/.test(name),
      sessionStart: name === "sessionstart", previousHead: payload.previous_head, testExitCode: payload.test_exit_code });
    const path = payload.transcript_path ?? payload.transcriptPath;
    const results = path ? [await result(path, false)] : [];
    const child = payload.agent_transcript_path;
    return child && child !== path ? [...results, await result(child, true)] : results;
  }

  private off(source: Pick<Source, "spaceId" | "cwd" | "repoSlug">): boolean {
    return Object.entries(this.options.spaces).some(([id, policy]) => {
      if (policy.memory !== "off") return false;
      const directory = policy.cwd ? resolve(policy.cwd) : undefined;
      const cwd = source.cwd ? resolve(source.cwd) : undefined;
      return source.spaceId === id || (policy.repo !== undefined && source.repoSlug === policy.repo)
        || (directory !== undefined && cwd !== undefined && (cwd === directory || cwd.startsWith(directory + sep)));
    });
  }

  private cursor(sourceId: string): Cursor | undefined {
    return this.db.query<Cursor>(`SELECT s.inode_gen, s.byte_offset, s.space_id, s.repo_slug, s.native_session_id, c.*
      FROM ingest_sources s JOIN ingest_checkpoints c USING(source_id) WHERE s.source_id = ?`).get(sourceId) ?? undefined;
  }

  private async read(source: Source, opts: TailOptions): Promise<TailResult> {
    const host = source.hostId ?? this.options.hostId;
    const identify = (path: string) => keys([host, source.harness, path]);
    const skipped = (path: string): TailResult => ({ sourceId: identify(path), inodeGen: null, byteOffset: 0, imported: 0, skipped: true });
    if (this.off(source)) return skipped(resolve(source.path));
    const path = await realpath(source.path).catch((error: unknown) => {
      if (errno(error, "ENOENT")) return undefined;
      throw error;
    });
    if (!path) return skipped(resolve(source.path));
    const sourceId = identify(path);
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      .catch((error: unknown) => { if (errno(error, "ENOENT")) return undefined; throw error; });
    if (!file) return skipped(path);
    try {
      const info = await file.stat();
      if (!info.isFile()) return skipped(path);
      const previous = this.cursor(sourceId);
      if (previous && this.off({ spaceId: previous.space_id ?? undefined, cwd: previous.cwd ?? undefined,
        repoSlug: previous.repo_slug ?? undefined })) return skipped(path);
      const identity = [info.dev, info.ino, info.birthtimeMs].join(":");
      const same = !!previous && previous.file_identity === identity && info.size >= previous.byte_offset
        && await sample(file, previous.byte_offset) === previous.sample_hash;
      const saved = same ? previous : undefined;
      const inodeGen = saved?.inode_gen ?? keys([identity, previous?.inode_gen ?? "initial"]);
      const episodeId = "ep-" + keys([sourceId, inodeGen]).slice(0, 32);
      let byteOffset = saved?.byte_offset ?? 0;
      const clean = (text: string) => redactText(text, this.options.secrets);
      const records: RecordRow[] = [];
      let meta = { cwd: source.cwd ?? saved?.cwd ?? undefined, repoSlug: source.repoSlug ?? saved?.repo_slug ?? undefined,
        spaceId: source.spaceId ?? saved?.space_id ?? undefined, nativeSessionId: source.nativeSessionId ?? saved?.native_session_id ?? undefined,
        interrupted: !!saved?.user_interrupted, lastHash: saved?.last_message_hash ?? undefined,
        lastOrigin: saved?.last_message_origin ?? undefined, testExitCode: saved?.test_exit_code ?? undefined };
      for await (const { start, next, data } of readLines(file, byteOffset, info.size, opts.finalize === true)) {
        byteOffset = next;
        if (!data) continue;
        const event = normalizeLine(data, source.harness);
        const cwd = event.cwd ?? meta.cwd;
        meta = { ...meta, cwd, spaceId: source.spaceId ?? event.spaceId ?? meta.spaceId,
          repoSlug: source.repoSlug ?? event.repoSlug ?? (event.cwd && event.cwd !== meta.cwd ? undefined : meta.repoSlug),
          nativeSessionId: source.nativeSessionId ?? event.nativeSessionId ?? meta.nativeSessionId,
          testExitCode: event.testExitCode ?? meta.testExitCode, interrupted: meta.interrupted || event.interrupt };
        if (this.off({ ...meta, repoSlug: meta.repoSlug ?? (cwd ? basename(normalize(cwd)) : undefined) })) return skipped(path);
        if (!event.role || !event.text.trim()) continue;
        const text = clean(event.text);
        const hash = keys([event.role, text]);
        const hasMirror = event.origin && meta.lastOrigin && meta.lastOrigin !== event.origin && meta.lastHash === hash;
        meta = { ...meta, lastHash: hash, lastOrigin: hasMirror ? undefined : event.origin };
        if (hasMirror) continue;
        const kind = event.role === "assistant" ? "assistant_message" : meta.interrupted || correction.test(text)
          ? "user_correction" : "user_message";
        if (event.role === "user") meta = { ...meta, interrupted: false };
        records.push({ byte_offset: start, kind, text, created_at: event.timestamp ?? Math.trunc(info.mtimeMs) });
      }
      const cwd = meta.cwd;
      const repo = (meta.repoSlug ?? (cwd ? basename(normalize(cwd)) : "")).normalize("NFKC").replace(/[^\p{L}\p{N}_.-]+/gu, "-")
        .replace(/^[.]+/, "").slice(0, 128);
      if (this.off({ ...meta, repoSlug: repo })) return skipped(path);
      const testExitCode = opts.testExitCode ?? meta.testExitCode;
      const oldEvidence = gitEvidenceSchema.nullable().parse(JSON.parse(saved?.git_evidence_json ?? "null"));
      const evidence = opts.finalize && cwd ? await readGitEvidence(cwd,
        { previousHead: opts.previousHead ?? saved?.git_baseline ?? undefined, testExitCode, secrets: this.options.secrets }) : null;
      const retained = evidence?.verifiedLevel === "unverified" && oldEvidence?.verifiedLevel !== "unverified" && oldEvidence?.head === evidence.head
        ? oldEvidence : evidence ?? oldEvidence;
      const baseline = opts.sessionStart && cwd ? (await readGitEvidence(cwd)).head : evidence?.head ?? saved?.git_baseline ?? null;
      const sampleHash = await sample(file, byteOffset);
      const current = await file.stat();
      if (current.size < info.size || (current.size === info.size && current.ctimeMs !== info.ctimeMs)) return skipped(path);
      const metadataHash = keys([meta.spaceId, repo, meta.nativeSessionId, testExitCode, retained]);
      const stored = this.store(source, { sourceId, path, host, episodeId, inodeGen, byteOffset, identity, sampleHash, metadataHash,
        records, repo, meta, baseline, testExitCode, evidence: retained, finalize: opts.finalize === true }, previous);
      if (!stored) return { sourceId, inodeGen, byteOffset, imported: 0, skipped: true };
      if (stored.pending === 2 && this.options.memoryDir) {
        this.materialize(sourceId, episodeId);
      }
      return { sourceId, inodeGen, byteOffset, imported: stored.imported, skipped: false };
    } finally {
      await file.close();
    }
  }

  private store(source: Source, data: { readonly sourceId: string; readonly path: string; readonly host: string;
    readonly episodeId: string; readonly inodeGen: string; readonly byteOffset: number; readonly identity: string;
    readonly sampleHash: string; readonly metadataHash: string; readonly records: readonly RecordRow[]; readonly repo: string;
    readonly meta: { cwd?: string; spaceId?: string; nativeSessionId?: string; interrupted: boolean; lastHash?: string; lastOrigin?: string };
    readonly baseline: string | null; readonly testExitCode?: number; readonly evidence: GitEvidence | null;
    readonly finalize: boolean }, previous?: Cursor) {
    return this.db.transaction(() => {
      const { sourceId, path, host, episodeId, inodeGen, byteOffset, identity, meta, evidence } = data;
      const cursor = this.cursor(sourceId);
      if (cursor?.inode_gen !== previous?.inode_gen || cursor?.byte_offset !== previous?.byte_offset
        || cursor?.metadata_hash !== previous?.metadata_hash) return undefined;
      const clean = (value?: string) => value === undefined ? null : redactText(value, this.options.secrets);
      this.db.run(`INSERT INTO ingest_sources(source_id, host_id, harness, space_id, repo_slug, terminal_id, instance_id,
        native_session_id, file_path, inode_gen, byte_offset, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET space_id=coalesce(excluded.space_id, ingest_sources.space_id),
        repo_slug=excluded.repo_slug, terminal_id=coalesce(excluded.terminal_id, ingest_sources.terminal_id),
        instance_id=coalesce(excluded.instance_id, ingest_sources.instance_id), native_session_id=excluded.native_session_id,
        file_path=excluded.file_path, inode_gen=excluded.inode_gen, byte_offset=excluded.byte_offset, updated_at=excluded.updated_at`,
      sourceId, clean(host), source.harness, clean(meta.spaceId), clean(data.repo || undefined), clean(source.terminalId),
      clean(source.instanceId), clean(meta.nativeSessionId), clean(path), inodeGen, byteOffset, Date.now());
      const forgotten = this.db.query("SELECT 1 FROM forgotten_episodes WHERE episode_id = ?").get(episodeId);
      const imported = forgotten ? 0 : data.records.reduce((count, record) => count + this.db.run(`INSERT OR IGNORE INTO ingest_records
        (source_id, inode_gen, byte_offset, episode_id, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      sourceId, inodeGen, record.byte_offset, episodeId, record.kind, record.text, record.created_at).changes, 0);
      const same = previous?.inode_gen === inodeGen ? previous : undefined;
      const dirty = !forgotten && (imported > 0 || data.metadataHash !== same?.metadata_hash || !!same?.materialize_pending);
      const pending = dirty ? (data.finalize || same?.materialize_pending === 2 ? 2 : 1) : 0;
      this.db.run(`INSERT OR REPLACE INTO ingest_checkpoints(source_id, file_identity, sample_hash, metadata_hash, user_interrupted,
        last_message_hash, last_message_origin, cwd, git_baseline, git_evidence_json, test_exit_code, materialize_pending)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, sourceId, identity, data.sampleHash, data.metadataHash, Number(meta.interrupted),
      meta.lastHash ?? null, meta.lastOrigin ?? null, clean(meta.cwd), data.baseline,
      evidence ? JSON.stringify(evidence) : null, data.testExitCode ?? null, pending);
      return { imported, pending };
    }).immediate();
  }

  private materialize(sourceId: string, episodeId: string): void {
    const memoryDir = this.options.memoryDir;
    if (!memoryDir) return;
    const source = this.db.query<{ host_id: string; harness: Source["harness"]; space_id: string | null; repo_slug: string | null;
      git_evidence_json: string | null; test_exit_code: number | null; materialize_pending: number }>(`SELECT s.*, c.git_evidence_json,
      c.test_exit_code, c.materialize_pending FROM ingest_sources s JOIN ingest_checkpoints c USING(source_id) WHERE s.source_id = ?`).get(sourceId);
    if (!source?.materialize_pending) return;
    const records = this.db.query<RecordRow>(`SELECT byte_offset, kind, text, created_at FROM ingest_records
      WHERE episode_id = ? ORDER BY byte_offset LIMIT 400`).all(episodeId);
    const first = records[0];
    if (first) {
      const evidence = gitEvidenceSchema.nullable().parse(JSON.parse(source.git_evidence_json ?? "null"));
      const verifiedLevel = evidence?.verifiedLevel ?? (source.test_exit_code === null ? "unverified" : source.test_exit_code === 0 ? "verified" : "pitfall");
      const goal = (records.find(({ kind }) => kind !== "assistant_message") ?? first).text.slice(0, 1500);
      const summary = records.map(({ kind, text }) => "- **" + kind + "** " + text.slice(0, 1500)).join("\n").slice(0, 32_000);
      const facts = [evidence?.head ? "HEAD " + evidence.head : "", ...(evidence?.status ?? []),
        ...(source.test_exit_code === null ? [] : ["Test exit code " + source.test_exit_code])].filter(Boolean);
      const repo = source.repo_slug && !source.repo_slug.includes("[REDACTED]") ? source.repo_slug : undefined;
      distillEpisode({ db: this.db, memoryDir, secrets: this.options.secrets }, { episodeId, hostId: source.host_id,
        harness: source.harness, spaceId: source.space_id ?? undefined, repoSlug: repo,
        title: goal.trim().split(/\r?\n/, 1)[0]!.slice(0, 120) || source.harness + " session", goal, summaryMd: summary,
        verifiedLevel, createdAt: first.created_at, pitfallsMd: verifiedLevel === "pitfall" ? facts.join("\n") : undefined,
        userCorrections: records.filter(({ kind }) => kind === "user_correction").map(({ text }) => text.slice(0, 1500)),
        gitCommits: [...(evidence?.commits ?? []), ...facts] });
    }
    this.db.run("UPDATE ingest_checkpoints SET materialize_pending = 0 WHERE source_id = ?", sourceId);
  }
}
