import { lstat, readdir, stat, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { z } from "zod";
import { ensurePrivateDirectory, loadConfig } from "../core/config.ts";
import { openDatabase } from "../core/db.ts";
import { knownCanonicalRepoIds, repositoryScopeForBot } from "./context.ts";
import { Harvester } from "./harvester.ts";
import type { HookEvent, TranscriptSource } from "./harvester.ts";

const pathField = z.string().min(1).max(4096).refine((p) => !p.includes("\0"));
const optsSchema = z.object({ days: z.number().int().min(0).max(36_500), homeDir: pathField.default(homedir),
  antigravityPaths: z.array(pathField).readonly().default([]), now: z.number().int().safe().default(Date.now) });

export interface BackfillOptions extends z.input<typeof optsSchema> {
  readonly harvester?: Pick<Harvester, "tail">;
  readonly env?: NodeJS.ProcessEnv;
}
export interface BackfillResult {
  readonly files: number;
  readonly imported: number;
  readonly skipped: number;
}

async function* recentFiles(path: string, since: number): AsyncGenerator<string> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) {
      if (info.isFile() && /^(?:\.jsonl|\.ndjson)$/i.test(extname(path)) && info.mtimeMs >= since) yield path;
      return;
    }
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() || entry.isFile()) yield* recentFiles(join(path, entry.name), since);
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

export async function backfill(input: BackfillOptions): Promise<BackfillResult> {
  const { days, homeDir, antigravityPaths, now } = optsSchema.parse(input);
  if (!input.harvester) {
    const config = loadConfig(input.env);
    const db = openDatabase(config.dbPath, { recoverRunning: false });
    try {
      const harvester = new Harvester(db, { memoryDir: config.memoryDir, spaces: config.bot.spaces, secrets: config.bot.dlp.secrets,
        botId: config.botId, allowedCanonicalRepoIds: knownCanonicalRepoIds(repositoryScopeForBot(config)) });
      return await backfill({ days, homeDir, antigravityPaths, now, harvester });
    } finally { db.close(); }
  }
  const roots: readonly (readonly [TranscriptSource["harness"], string])[] = [
    ["claude", join(homeDir, ".claude", "projects")], ["codex", join(homeDir, ".codex", "sessions")],
    ["codex", join(homeDir, ".codex", "archived_sessions")],
    ["antigravity", join(homeDir, ".gemini", "antigravity", "transcripts")],
    ["antigravity", join(homeDir, ".antigravity", "transcripts")],
    ...antigravityPaths.map((path) => ["antigravity", resolve(path)] as const),
  ];
  let result: BackfillResult = { files: 0, imported: 0, skipped: 0 };
  for (const [harness, root] of roots) {
    for await (const path of recentFiles(root, now - days * 86_400_000)) {
      const read = await input.harvester.tail({ harness, path }, { finalize: true });
      result = { files: result.files + 1, imported: result.imported + read.imported, skipped: result.skipped + Number(read.skipped) };
    }
  }
  return result;
}

const hookFrame = z.object({
  harness: z.enum(["claude", "codex", "antigravity", "shell"]), terminalId: pathField.optional(), payload: z.record(z.unknown()),
});
const MAX_FRAME = 256 * 1024;

export interface HookListener {
  readonly path: string;
  close(): Promise<void>;
}

function decodeHook(bytes: Buffer): HookEvent | undefined {
  try {
    const event = hookFrame.safeParse(JSON.parse(bytes.toString("utf8")));
    return event.success ? event.data : undefined;
  } catch { return undefined; }
}

function handleConnection(socket: Socket, onEvent: (event: HookEvent) => unknown, onError?: (error: unknown) => void): void {
  let frame = Buffer.alloc(0);
  socket.setTimeout(1000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: Buffer) => {
    if (frame.length + chunk.length > MAX_FRAME) { socket.destroy(); return; }
    frame = Buffer.concat([frame, chunk]);
    const newline = frame.indexOf(10);
    if (newline < 0) return;
    const event = decodeHook(frame.subarray(0, newline));
    socket.destroy();
    if (event) void Promise.resolve().then(() => onEvent(event)).catch((error) => onError?.(error));
  });
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    function failed(error: Error) {
      server.off("listening", ready);
      reject(error);
    }
    function ready() {
      server.off("error", failed);
      resolve();
    }
    server.once("error", failed);
    server.once("listening", ready);
    server.listen(path);
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error("Expected a Unix socket at " + path);
  const stale = await new Promise<boolean>((resolve) => {
    const probe = createConnection(path);
    probe.setTimeout(300, () => { probe.destroy(); resolve(false); });
    probe.once("connect", () => { probe.destroy(); resolve(false); });
    probe.once("error", (err: NodeJS.ErrnoException) => resolve(err.code === "ECONNREFUSED"));
  });
  if (!stale) throw new Error("Hook endpoint is already listening: " + path);
  const current = await lstat(path);
  if (!current.isSocket() || current.ino !== existing.ino || current.dev !== existing.dev) {
    throw new Error("Hook endpoint changed while starting");
  }
  await unlink(path);
}

export async function startHookListener(stateDir: string, onEvent: (event: HookEvent) => unknown,
  onError?: (error: unknown) => void): Promise<HookListener> {
  const directory = resolve(pathField.parse(stateDir));
  ensurePrivateDirectory(directory);
  const path = join(directory, "botd.sock");
  await removeStaleSocket(path);
  const server = createServer((socket) => handleConnection(socket, onEvent, onError));
  await listen(server, path);
  server.on("error", (error) => onError?.(error));
  return { path, close: () => new Promise<void>((resolve, reject) => {
    if (!server.listening) { resolve(); return; }
    server.close((error) => error ? reject(error) : resolve());
  }) };
}
