import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { EndpointFileSchema, type ChatEventRecord, type ChatTurnRecord, type EndpointFile } from "../../src/chat/contracts.ts";
import { createOrcaItem } from "../../src/core/orca-board.ts";

const cli = ["run", resolve(import.meta.dir, "../../bin/hc-bot.ts")];
const targetDir = resolve(import.meta.dir, "../../rust/target");
const hasBinary = (binary: string) => ["release", "debug"].some((profile) =>
  existsSync(join(targetDir, profile, binary)),
);
const conditionalTest = test as typeof test & { skipIf(condition: boolean): typeof test };
const daemonTest = conditionalTest.skipIf(!hasBinary("herdr-botd"));
const rustStackTest = conditionalTest.skipIf(!hasBinary("herdr-botd") || !hasBinary("hc-bot-tui"));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hc-rust-"));
  const stateDir = join(root, "state");
  const endpointPath = join(stateDir, "endpoint.json");
  const dbPath = join(stateDir, "botd.sqlite");
  const env = {
    HOME: join(root, "home"),
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    TERM: "xterm-256color",
    HERDR_APP_HOME: join(root, "herdr"),
    HERDR_BOT_STATE_DIR: stateDir,
    HERDR_BOT_CONFIG_DIR: join(root, "config"),
    HERDR_BOT_MODEL: "deterministic",
  };
  mkdirSync(env.HOME);

  function run(args: string[], extraEnv?: NodeJS.ProcessEnv) {
    const result = spawnSync(process.execPath, [...cli, ...args], {
      cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 12_000,
    });
    if (result.error) throw result.error;
    return result;
  }

  function json(args: string[], extraEnv?: NodeJS.ProcessEnv): unknown {
    const result = run(args, extraEnv);
    if (result.status !== 0) throw new Error(args.join(" ") + " failed\n" + result.stderr);
    return JSON.parse(result.stdout);
  }

  return {
    root, stateDir, dbPath, endpointPath, env, run, json,
    start(args: string[] = [], extraEnv?: NodeJS.ProcessEnv): EndpointFile {
      const ready = json(["daemon", "start", ...args], extraEnv);
      const endpoint = EndpointFileSchema.parse(JSON.parse(readFileSync(endpointPath, "utf8")));
      expect(ready).toMatchObject({ ok: true, pid: endpoint.pid, port: endpoint.port, endpoint_path: endpointPath });
      return endpoint;
    },
    stop(pid: number): void {
      expect(json(["daemon", "stop"])).toMatchObject({ ok: true, stopped: true, pid });
    },
    close(): void {
      try {
        if (existsSync(endpointPath) || existsSync(join(stateDir, "botd.pid"))) json(["daemon", "stop"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

async function request<T>(endpoint: EndpointFile, path: string, status = 200, body?: object): Promise<T> {
  const response = await fetch("http://127.0.0.1:" + endpoint.port + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(2_000),
  });
  if (response.status !== status) {
    throw new Error(path + " returned " + response.status + " (expected " + status + ")\n" + await response.text());
  }
  return await response.json() as T;
}

interface EventPage {
  readonly last_seq: number;
  readonly events: readonly ChatEventRecord[];
}

interface TurnSnapshot {
  readonly last_seq: number;
  readonly turns: readonly Omit<ChatTurnRecord, "client_msg_id">[];
}

async function waitForTurn(endpoint: EndpointFile, chat: string, turnId: string, afterSeq = 0): Promise<EventPage> {
  const path = "/v1/chat/events?chat_id=" + encodeURIComponent(chat) + "&after_seq=" + afterSeq;
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const page = await request<EventPage>(endpoint, path);
    const done = page.events.find((event) => event.kind === "turn_done" && event.turn_id === turnId);
    if (done) {
      expect(done.payload.status).toBe("succeeded");
      return page;
    }
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for turn " + turnId);
}

daemonTest("starts and stops herdr-botd through hc-bot and prevents a second instance", () => {
  const local = fixture();
  try {
    const endpoint = local.start(["--rust", "--generation=7"]);
    expect(endpoint.token).toMatch(/^[0-9a-f]{64}$/u);
    expect(local.json(["daemon", "status"])).toMatchObject({
      running: true, pid: endpoint.pid, port: endpoint.port,
      health: { ok: true, pid: endpoint.pid, generation: 7, channel: "herdr_local" },
    });

    for (const args of [["--rust"], []]) {
      const second = local.run(["daemon", "run", ...args]);
      expect(second.signal).toBeNull();
      expect(second.status).toBe(1);
      expect(second.stderr).toContain("Daemon is already running");
    }
    expect(EndpointFileSchema.parse(JSON.parse(readFileSync(local.endpointPath, "utf8")))).toEqual(endpoint);

    local.stop(endpoint.pid);
    expect(local.json(["daemon", "status"])).toMatchObject({ running: false, pid: null, port: null });
    for (const file of ["botd.pid", "endpoint.json", "botd.lock"]) {
      expect(existsSync(join(local.stateDir, file))).toBe(false);
    }
  } finally {
    local.close();
  }
}, 30_000);

rustStackTest("runs the Rust TUI in a PTY against herdr-botd, including model, board, copy, and thread switching", async () => {
  const local = fixture();
  const abort = new AbortController();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let output = "";
  let exitCode: number | undefined;
  const decoder = new TextDecoder();

  async function waitForFrame(offset: number, description: string, matches: (plain: string) => boolean) {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && exitCode === undefined) {
      for (const [frame] of output.slice(offset).matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/gu)) {
        if (matches(stripVTControlCharacters(frame))) return;
      }
      await Bun.sleep(10);
    }
    const cause = exitCode === undefined ? "Timed out" : "TUI exited with code " + exitCode;
    throw new Error(cause + " while waiting for " + description + "\n" + stripVTControlCharacters(output.slice(-2000)));
  }

  try {
    const endpoint = local.start([], { HERDR_BOT_RUST_DAEMON: "1" });
    const chat = "rust-stack";
    const repo = "pty-repo";
    const prompt = "Verify the Rust stack";
    const reply = "Understood: " + prompt;
    const boardTitle = "Review the Rust daemon";

    const db = new Database(local.dbPath, { create: false, strict: true });
    try {
      createOrcaItem(db, { title: boardTitle, status: "needs_you" });
    } finally {
      db.close();
    }

    child = Bun.spawn([process.execPath, ...cli, "tui", "--chat=" + chat, "--repo=" + repo, "--cwd=" + local.root], {
      cwd: local.root,
      env: local.env,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
      terminal: {
        cols: 120, rows: 32,
        data(_terminal, bytes) { output += decoder.decode(bytes, { stream: true }); },
      },
    });
    void child.exited.then((code) => { exitCode = code; });
    const terminal = child.terminal;
    if (!terminal) throw new Error("Bun failed to attach a PTY");
    await waitForFrame(0, "the Rust TUI's WebSocket connection", (plain) =>
      plain.includes("bot>") && / · ws(?: |\r|\n)/u.test(plain),
    );

    const send = (command: string) => {
      const offset = output.length;
      terminal.write(command + "\r");
      return offset;
    };
    await waitForFrame(send(prompt), "the committed deterministic reply", (plain) =>
      plain.includes("assistant> " + reply) && plain.includes("[deterministic · "),
    );
    const snapshot = await request<TurnSnapshot>(endpoint, "/v1/chat/turns?chat_id=" + chat);
    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.turns[0]).toMatchObject({ user_text: prompt, reply_md: reply, status: "succeeded" });

    await waitForFrame(send("/model"), "the model catalog", (plain) => plain.includes("Agent deterministic") && plain.includes("可用智能体"));
    await waitForFrame(send("/board"), "the board entry from SQLite", (plain) => plain.includes("Needs you (1)") && plain.includes(boardTitle));

    const copyOffset = send("/copy reply");
    await waitForFrame(copyOffset, "the clipboard confirmation", (plain) => plain.includes("已复制回复到剪贴板"));
    expect(output.slice(copyOffset)).toContain("\x1b]52;c;" + Buffer.from(reply).toString("base64") + "\x07");

    await waitForFrame(send("/new e2e-next"), "the new thread", (plain) => plain.includes("Switched to new thread: main:e2e-next"));
    const afterSwitch = new Database(local.dbPath, { readonly: true, strict: true });
    try {
      expect(afterSwitch.query("SELECT bot_id, scope_repo FROM chats WHERE chat_id = ?").get("main:e2e-next"))
        .toEqual({ bot_id: "main", scope_repo: repo });
    } finally {
      afterSwitch.close();
    }

    send("/exit");
    expect(await child.exited).toBe(0);
    local.stop(endpoint.pid);
  } finally {
    try {
      child?.terminal?.close();
      abort.abort();
      await child?.exited;
    } finally {
      local.close();
    }
  }
}, 35_000);

daemonTest("preserves history, UTF-16LE idempotency, and event cursors across a TS → Rust → TS rollback", async () => {
  const local = fixture();
  const chat = "rust-rollback";
  const turnsPath = "/v1/chat/turns?chat_id=" + chat;
  const eventsPath = "/v1/chat/events?chat_id=" + chat;
  const sendPath = "/v1/chat/send";
  const first = { chat_id: chat, client_msg_id: "ts-first", text: "验证 UTF-16 指纹 🙂" };
  const second = { chat_id: chat, client_msg_id: "rust-second", text: "回滚之前保留这轮 🦀" };
  try {
    const ts = local.start();
    const { turn_id: firstId } = await request<{ turn_id: string }>(ts, sendPath, 202, first);
    const before = await waitForTurn(ts, chat, firstId);
    const initialSnapshot = await request<TurnSnapshot>(ts, turnsPath);
    expect(initialSnapshot.last_seq).toBe(before.last_seq);
    expect(initialSnapshot.turns).toHaveLength(1);
    expect(initialSnapshot.turns[0]).toMatchObject({ turn_id: firstId, reply_md: "Understood: " + first.text });
    local.stop(ts.pid);

    const rust = local.start(["--rust", "--generation", "2"]);
    expect(rust.generation).toBe(2);
    expect(await request<TurnSnapshot>(rust, turnsPath)).toEqual(initialSnapshot);
    expect(await request(rust, sendPath, 200, first)).toMatchObject({ duplicate: true, turn_id: firstId });
    expect(await request(rust, sendPath, 409, { ...first, text: first.text + "!" })).toMatchObject({ error: "idempotency_conflict" });
    const { turn_id: secondId } = await request<{ turn_id: string }>(rust, sendPath, 202, second);
    const extension = await waitForTurn(rust, chat, secondId, before.last_seq);
    expect(extension.last_seq).toBeGreaterThan(before.last_seq);
    const expandedSnapshot = await request<TurnSnapshot>(rust, turnsPath);
    expect(expandedSnapshot.last_seq).toBe(extension.last_seq);
    expect(expandedSnapshot.turns).toHaveLength(2);
    expect(expandedSnapshot.turns[0]).toEqual(initialSnapshot.turns[0]);
    expect(expandedSnapshot.turns[1]).toMatchObject({ turn_id: secondId, reply_md: "Understood: " + second.text });
    local.stop(rust.pid);

    const rolledBack = local.start();
    expect(await request<TurnSnapshot>(rolledBack, turnsPath)).toEqual(expandedSnapshot);
    expect(await request<EventPage>(rolledBack, eventsPath + "&after_seq=" + before.last_seq)).toEqual(extension);
    expect(await request<EventPage>(rolledBack, eventsPath)).toMatchObject({
      last_seq: extension.last_seq, events: [...before.events, ...extension.events],
    });
    expect(await request(rolledBack, sendPath, 200, second)).toMatchObject({ duplicate: true, turn_id: secondId });
    expect(await request(rolledBack, sendPath, 409, { ...second, text: second.text + "!" })).toMatchObject({ error: "idempotency_conflict" });

    const db = new Database(local.dbPath, { readonly: true, strict: true });
    try {
      const fingerprint = db.query("SELECT fingerprint FROM chat_turn_fingerprints WHERE turn_id = ?");
      for (const [id, original] of [[firstId, first.text], [secondId, second.text]] as const) {
        expect(fingerprint.get(id)).toEqual({ fingerprint: createHash("sha256").update(original, "utf16le").digest("hex") });
      }
    } finally {
      db.close();
    }
    local.stop(rolledBack.pid);
  } finally {
    local.close();
  }
}, 40_000);
