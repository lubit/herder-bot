import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BrainEngine, FileSystemPromptFilesProvider } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import { SqliteChatStore, type ModelProvider } from "../../src/chat/contracts.ts";
import { ProviderRegistry } from "../../src/chat/model-providers.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { formatOsc7501 } from "../../src/chat/tui.ts";
import { loadConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { createOrcaItem } from "../../src/core/orca-board.ts";

const repoRoot = resolve(import.meta.dir, "../..");
const hasRustTui = ["release", "debug"].some((profile) =>
  existsSync(join(repoRoot, "rust", "target", profile, "hc-bot-tui")),
);
const rustTest = (test as typeof test & { skipIf(condition: boolean): typeof test }).skipIf(!hasRustTui);

rustTest("launches the Rust TUI against botd and renders two turns in a real PTY", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-e2e-"));
  const chatId = "e2e-rust";
  const repoSlug = "e2e-repo";
  const boardTitle = "Verify the Rust TUI launch";
  const firstInput = "Render the Markdown example";
  const secondInput = "Check the reused session";
  const command = "printf e2e-command-preview";
  const thinking = "Reviewing the Markdown layout";
  const heading = "跨栈回归";
  const firstReply = [
    "# " + heading,
    "",
    "| 语言 | Result |",
    "| --- | --- |",
    "| 中文 | aligned |",
    "",
    "```rust",
    "fn main() {}",
    "```",
  ].join("\n");
  const secondReply = "The reused session replied once.";
  const footer = "[codex · e2e-model · ";
  const clearToEnd = "\x1b[0J";
  const gates = {
    ready: Promise.withResolvers<void>(),
    firstReply: Promise.withResolvers<void>(),
    finishFirst: Promise.withResolvers<void>(),
    finishSecond: Promise.withResolvers<void>(),
  };
  const provider: ModelProvider = {
    id: "codex",
    persistentSession: true,
    async *stream({ userText }) {
      if (userText === firstInput) {
        yield { kind: "session_status", state: "cold_start" };
        await gates.ready.promise;
        yield { kind: "session_status", state: "ready" };
        yield { kind: "thinking_delta", text: "**" + thinking + "**\n", source: "summary" };
        yield { kind: "tool_event", payload: {
          id: "e2e-command", tool: "command_execution", tool_kind: "command_execution", state: "running", summary: command,
        } };
        await gates.firstReply.promise;
        yield { kind: "delta", text: firstReply };
        await gates.finishFirst.promise;
        return;
      }
      if (userText !== secondInput) throw new Error("Unexpected E2E prompt: " + userText);
      yield { kind: "session_status", state: "reused" };
      yield { kind: "delta", text: secondReply };
      await gates.finishSecond.promise;
    },
  };

  let output = "";
  let exitCode: number | undefined;
  const decoder = new TextDecoder();
  const abortChild = new AbortController();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let db: ReturnType<typeof openDatabase> | undefined;
  let brain: BrainEngine | undefined;
  let server: ChatServer | undefined;

  async function waitForFrame(offset: number, description: string, matches: (plain: string) => boolean): Promise<string> {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      // Match complete redraws so live previews and scrollback commits are checked separately.
      for (const [frame] of output.slice(offset).matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/gu)) {
        if (matches(stripVTControlCharacters(frame))) return frame;
      }
      if (exitCode !== undefined) break;
      await Bun.sleep(10);
    }
    const cause = exitCode === undefined ? "Timed out" : "TUI exited with code " + exitCode;
    throw new Error(cause + " while waiting for " + description + "\n" + stripVTControlCharacters(output.slice(-2500)));
  }

  try {
    const env = {
      PATH: process.env.PATH,
      TERM: "xterm-256color",
      HERDR_APP_HOME: join(root, "herdr-app"),
      HERDR_BOT_STATE_DIR: join(root, "state"),
      HERDR_BOT_CONFIG_DIR: join(root, "config"),
    };
    const config = loadConfig(env);
    db = openDatabase(config.dbPath);
    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const localAdapter = new HerdrLocalChannelAdapter();
    hub.register(localAdapter);
    brain = new BrainEngine({
      db, store, hub,
      providerRegistry: new ProviderRegistry(config.bot.model, { modelProvider: provider, detectExecutable: () => undefined, env }),
      promptFiles: new FileSystemPromptFilesProvider({
        soulPath: join(config.botDir, "SOUL.md"),
        memoryPath: join(config.botDir, "MEMORY.md"),
        userPath: join(config.memoryDir, "USER.md"),
      }),
    });
    server = new ChatServer({
      db, store, hub, localAdapter, brain,
      configDir: config.configDir, botDir: config.botDir, memoryDir: config.memoryDir,
      endpointPath: join(config.stateDir, "endpoint.json"),
    });
    await server.start();

    // Leave both TUI override variables unset to exercise the normal launcher selection.
    child = Bun.spawn([
      process.execPath, "run", "bin/hc-bot.ts", "tui", "--chat=" + chatId, "--repo=" + repoSlug,
      "--cwd=" + root, "--provider=codex", "--model=e2e-model",
      "--state-dir=" + config.stateDir, "--config-dir=" + config.configDir,
    ], {
      cwd: repoRoot, env, signal: AbortSignal.any([abortChild.signal, AbortSignal.timeout(15_000)]),
      terminal: {
        cols: 120, rows: 32,
        data(_terminal, bytes) { output += decoder.decode(bytes, { stream: true }); },
      },
    });
    void child.exited.then((code) => { exitCode = code; });
    const terminal = child.terminal;
    if (!terminal) throw new Error("Bun failed to attach a PTY");
    await waitForFrame(0, "the Rust prompt with a live WebSocket", (plain) => plain.includes("bot>") && / · ws(?: |\r|\n)/u.test(plain));

    const firstOffset = output.length;
    terminal.write(firstInput + "\r");
    await waitForFrame(firstOffset, "the cold-start status", (plain) => plain.includes("正在连接"));
    gates.ready.resolve();
    await waitForFrame(firstOffset, "the live command and thinking preview", (plain) =>
      plain.includes(command) && plain.includes("思考 · " + thinking),
    );

    const firstReplyOffset = output.length;
    gates.firstReply.resolve();
    const replyFrame = await waitForFrame(firstReplyOffset, "the first streamed heading", (plain) =>
      plain.includes("assistant>") && plain.includes(heading),
    );
    expect(replyFrame.slice(0, replyFrame.indexOf("assistant>"))).toContain(clearToEnd);
    const plainReply = stripVTControlCharacters(replyFrame);
    expect(plainReply).toContain("┌");
    expect(plainReply).toContain("└");
    expect(plainReply).toMatch(/│ 中文 +│ aligned +│/u);
    expect(plainReply).toContain("╭─ rust");
    expect(plainReply).toContain("│ fn main() {}");

    const firstDoneOffset = output.length;
    gates.finishFirst.resolve();
    const firstDoneFrame = await waitForFrame(firstDoneOffset, "the first turn footer", (plain) => plain.includes(footer));
    expect(stripVTControlCharacters(firstDoneFrame)).toContain("╰─");
    const afterFirstReply = stripVTControlCharacters(output.slice(output.indexOf(replyFrame, firstReplyOffset)));
    expect(afterFirstReply).not.toContain(command);
    expect(afterFirstReply).not.toContain(thinking);
    expect(afterFirstReply).not.toContain("│ ```");
    const firstTranscript = output.slice(firstOffset);
    const workingAt = firstTranscript.indexOf(formatOsc7501("working"));
    expect(workingAt).toBeGreaterThanOrEqual(0);
    expect(firstTranscript.indexOf(formatOsc7501("idle"))).toBeGreaterThan(workingAt);

    const secondOffset = output.length;
    terminal.write(secondInput + "\r");
    await waitForFrame(secondOffset, "the second turn's single-line preview", (plain) => plain.includes("assistant> " + secondReply));
    const secondDoneOffset = output.length;
    gates.finishSecond.resolve();
    const secondDoneFrame = await waitForFrame(secondDoneOffset, "the second turn's scrollback commit", (plain) => plain.includes(footer));
    // The line can appear in multiple redraws of the preview, but the final commit must contain it once.
    expect(stripVTControlCharacters(secondDoneFrame).split(secondReply)).toHaveLength(2);
    expect(stripVTControlCharacters(output.slice(secondOffset))).not.toContain("正在连接");
    const events = store.listEventsAfter(chatId, 0);
    expect(events.some(({ kind, payload }) => kind === "turn_status" && payload.session_state === "reused"
      && payload.session_reused === true && payload.phase === "thinking")).toBe(true);
    expect(events.filter(({ kind }) => kind === "turn_done").map(({ payload }) => payload.reply_md)).toEqual([firstReply, secondReply]);

    const thinkingOffset = output.length;
    terminal.write("/thinking\r");
    await waitForFrame(thinkingOffset, "/thinking output", (plain) => plain.includes("Thinking: summary"));

    createOrcaItem(db, { chatId, title: boardTitle, status: "needs_you" });
    const boardOffset = output.length;
    terminal.write("/board\r");
    await waitForFrame(boardOffset, "/board output from SQLite", (plain) => plain.includes("Needs you (1)") && plain.includes(boardTitle));

    const newOffset = output.length;
    terminal.write("/new e2e-next\r");
    await waitForFrame(newOffset, "/new thread switch", (plain) => plain.includes("Switched to new thread: main:e2e-next"));
    expect(store.getChat("main:e2e-next")).toMatchObject({ bot_id: "main", scope_repo: repoSlug });

    terminal.write("/exit\r");
    expect(await child.exited).toBe(0);
  } finally {
    for (const gate of Object.values(gates)) gate.resolve();
    child?.terminal?.close();
    abortChild.abort();
    await child?.exited;
    await brain?.closeAll();
    await server?.stop();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
