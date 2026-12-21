import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const rustTuiBin = ["release", "debug"].map((profile) =>
  join(repoRoot, "rust", "target", profile, "hc-bot-tui"),
).find(existsSync);
const rustTest = (test as typeof test & { skipIf(condition: boolean): typeof test }).skipIf(!rustTuiBin);

function scrollbackRows(transcript: string): string[] {
  // Scrollback writes clear each row before its text. Live redraws clear only after the text.
  return transcript.match(/\r\x1b\[0K[^\r\n]*\r+\n/gu) ?? [];
}

function spawnTui(command: string[], env: NodeJS.ProcessEnv) {
  let output = "";
  let exitCode: number | undefined;
  const decoder = new TextDecoder();
  const abortChild = new AbortController();
  const child = Bun.spawn(command, {
    cwd: repoRoot, env, signal: AbortSignal.any([abortChild.signal, AbortSignal.timeout(15_000)]),
    terminal: {
      cols: 120, rows: 32,
      data(_terminal, bytes) { output += decoder.decode(bytes, { stream: true }); },
    },
  });
  void child.exited.then((code) => { exitCode = code; });
  const terminal = child.terminal;
  if (!terminal) throw new Error("Bun failed to attach a PTY");

  async function waitFor<T>(description: string, read: () => T | undefined): Promise<T> {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const found = read();
      if (found !== undefined) return found;
      if (exitCode !== undefined) break;
      await Bun.sleep(10);
    }
    const cause = exitCode === undefined ? "Timed out" : "TUI exited with code " + exitCode;
    throw new Error(cause + " while waiting for " + description + "\n" + stripVTControlCharacters(output.slice(-2500)));
  }

  function waitForFrame(offset: number, description: string, matches: (plain: string) => boolean): Promise<string> {
    return waitFor(description, () => {
      // Match complete redraws so live previews and scrollback commits are checked separately.
      for (const [frame] of output.slice(offset).matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/gu)) {
        if (matches(stripVTControlCharacters(frame))) return frame;
      }
    });
  }

  return {
    get output() { return output; },
    terminal, waitFor, waitForFrame,
    exited: child.exited,
    async close() {
      terminal.close();
      abortChild.abort();
      await child.exited;
    },
  };
}

function tuiTestArgs(chatId: string, repoSlug: string, cwd: string, config: ReturnType<typeof loadConfig>): string[] {
  return [
    "--chat=" + chatId, "--repo=" + repoSlug, "--cwd=" + cwd, "--provider=codex", "--model=e2e-model",
    "--state-dir=" + config.stateDir, "--config-dir=" + config.configDir,
  ];
}

function tuiTestEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    TERM: "xterm-256color",
    HERDR_APP_HOME: join(root, "herdr-app"),
    HERDR_BOT_STATE_DIR: join(root, "state"),
    HERDR_BOT_CONFIG_DIR: join(root, "config"),
  };
}

async function startTestDaemon(env: NodeJS.ProcessEnv, provider: ModelProvider) {
  const config = loadConfig(env);
  const db = openDatabase(config.dbPath);
  const store = new SqliteChatStore(db);
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);
  const brain = new BrainEngine({
    db, store, hub,
    providerRegistry: new ProviderRegistry(config.bot.model, { modelProvider: provider, detectExecutable: () => undefined, env }),
    promptFiles: new FileSystemPromptFilesProvider({
      soulPath: join(config.botDir, "SOUL.md"),
      memoryPath: join(config.botDir, "MEMORY.md"),
      userPath: join(config.memoryDir, "USER.md"),
    }),
  });
  const server = new ChatServer({
    db, store, hub, localAdapter, brain,
    configDir: config.configDir, botDir: config.botDir, memoryDir: config.memoryDir,
    endpointPath: join(config.stateDir, "endpoint.json"),
  });
  async function close() {
    await brain.closeAll();
    await server.stop();
    db.close();
  }
  try {
    await server.start();
  } catch (error) {
    await close();
    throw error;
  }
  return { config, db, store, close };
}

rustTest("renders turns, clears live tool calls, and handles completion, multiline input and copying in a real PTY", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-e2e-"));
  const chatId = "e2e-rust";
  const repoSlug = "e2e-repo";
  const boardTitle = "Verify the Rust TUI launch";
  const firstInput = "Render the Markdown example";
  // 120 terminal columns minus the five-column prompt and one reserved column.
  const firstInputRow = "中".repeat(57);
  const wrappedInputRow = "检查复用的会话";
  const pastedInputRow = "再检查第二行。";
  const secondInput = firstInputRow + wrappedInputRow + "\n" + pastedInputRow;
  const command = "/bin/zsh -lc 'LC_ALL=C rg e2e-command-preview src'";
  const mcpTools = ["list_mcp_resources", "list_mcp_resource_templates"];
  const semanticHint = "正在检索代码与文件";
  const resultsHint = "正在整理工具结果…";
  const thinking = "Reviewing the Markdown layout";
  const heading = "跨栈回归";
  const lastCode = 'fn main() {\n    println!("你好");\n}';
  const firstReply = [
    "# " + heading,
    "",
    "| 语言 | Result |",
    "| --- | --- |",
    "| `中文` | **aligned** *fast* ~~old~~ |",
    "",
    "```rust",
    lastCode,
    "```",
  ].join("\n");
  const secondReply = "The reused session replied once.";
  const footer = "[codex · e2e-model · ";
  const clearToEnd = "\x1b[0J";
  const userForeground = "\x1b[0;33m";
  const gates = {
    ready: Promise.withResolvers<void>(),
    commandDone: Promise.withResolvers<void>(),
    mcpRunning: Promise.withResolvers<void>(),
    mcpDone: Promise.withResolvers<void>(),
    thinking: Promise.withResolvers<void>(),
    firstReply: Promise.withResolvers<void>(),
    finishFirst: Promise.withResolvers<void>(),
    finishSecond: Promise.withResolvers<void>(),
  };
  const commandPayload = {
    id: "e2e-command", tool: "command_execution", tool_kind: "command_execution" as const, summary: command,
  };
  const provider: ModelProvider = {
    id: "codex",
    persistentSession: true,
    async *stream({ userText }) {
      if (userText === firstInput) {
        yield { kind: "session_status", state: "cold_start" };
        await gates.ready.promise;
        yield { kind: "session_status", state: "ready" };
        yield { kind: "tool_event", payload: { ...commandPayload, state: "running" } };
        await gates.commandDone.promise;
        yield { kind: "tool_event", payload: { ...commandPayload, state: "done" } };
        await gates.mcpRunning.promise;
        for (const tool of mcpTools) {
          yield { kind: "tool_event", payload: { id: "e2e-" + tool, tool, state: "running" } };
        }
        await gates.mcpDone.promise;
        for (const tool of mcpTools) {
          yield { kind: "tool_event", payload: { id: "e2e-" + tool, tool, state: "done" } };
        }
        await gates.thinking.promise;
        yield { kind: "thinking_delta", text: "**" + thinking + "**\n", source: "summary" };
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

  const env = tuiTestEnv(root);
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  let child: ReturnType<typeof spawnTui> | undefined;
  try {
    daemon = await startTestDaemon(env, provider);
    const { config, db, store } = daemon;
    // Exercise the normal launcher selection.
    const tui = child = spawnTui([
      process.execPath, "run", "bin/hc-bot.ts", "tui", ...tuiTestArgs(chatId, repoSlug, root, config),
    ], env);
    const { terminal, waitForFrame } = tui;
    await waitForFrame(0, "the Rust prompt with a live WebSocket", (plain) => plain.includes("you>") && / · ws(?: |\r|\n)/u.test(plain));

    const firstOffset = tui.output.length;
    terminal.write(firstInput + "\r");
    await waitForFrame(firstOffset, "the cold-start status", (plain) => plain.includes("正在连接"));
    gates.ready.resolve();
    await waitForFrame(firstOffset, "semantic progress without a thinking delta", (plain) =>
      plain.includes(command) && plain.includes("思考 · " + semanticHint),
    );
    const commandDoneOffset = tui.output.length;
    gates.commandDone.resolve();
    await waitForFrame(commandDoneOffset, "processing the command result", (plain) =>
      plain.includes("思考 · " + resultsHint) && !plain.includes(semanticHint),
    );
    const mcpRunningOffset = tui.output.length;
    gates.mcpRunning.resolve();
    await waitForFrame(mcpRunningOffset, "both MCP tools running in the live region", (plain) =>
      mcpTools.every((tool) => plain.includes("▸ " + tool)),
    );
    const mcpDoneOffset = tui.output.length;
    gates.mcpDone.resolve();
    await waitForFrame(mcpDoneOffset, "both MCP tools completing in the live region", (plain) =>
      mcpTools.every((tool) => plain.includes("✓ " + tool) && !plain.includes("▸ " + tool)),
    );
    const thinkingPreviewOffset = tui.output.length;
    gates.thinking.resolve();
    await waitForFrame(thinkingPreviewOffset, "the live tools and thinking preview", (plain) =>
      plain.includes(command) && mcpTools.every((tool) => plain.includes("✓ " + tool))
      && plain.includes("思考 · " + thinking) && !plain.includes(resultsHint),
    );

    const firstReplyOffset = tui.output.length;
    gates.firstReply.resolve();
    const replyFrame = await waitForFrame(firstReplyOffset, "the first streamed heading", (plain) =>
      plain.includes("assistant>") && plain.includes(heading),
    );
    expect(replyFrame.slice(0, replyFrame.indexOf("assistant>"))).toContain(clearToEnd);
    expect(replyFrame).toContain("\x1b[0;1;36massistant>");
    const plainReply = stripVTControlCharacters(replyFrame);
    expect(plainReply).toContain("┌");
    expect(plainReply).toContain("└");
    expect(plainReply).toMatch(/│ `中文` +│ aligned fast old +│/u);
    expect(replyFrame).toContain("\x1b[0;36m中文");
    expect(replyFrame).toContain("\x1b[0;1maligned");
    expect(replyFrame).toContain("\x1b[0;3mfast");
    expect(replyFrame).toContain("\x1b[0;2;9mold");
    expect(plainReply).toContain("╭─ rust");
    expect(plainReply).toContain("│ fn main() {");

    const firstDoneOffset = tui.output.length;
    gates.finishFirst.resolve();
    const firstDoneFrame = await waitForFrame(firstDoneOffset, "the first turn footer", (plain) => plain.includes(footer));
    expect(stripVTControlCharacters(firstDoneFrame)).toContain("╰─");
    const replyFrameOffset = tui.output.indexOf(replyFrame, firstReplyOffset);
    const rawBeforeReply = scrollbackRows(tui.output.slice(firstOffset, replyFrameOffset)).join("");
    expect(rawBeforeReply).toContain(userForeground + firstInput);
    const committedBeforeReply = stripVTControlCharacters(rawBeforeReply);
    expect(committedBeforeReply).toContain("you> " + firstInput);
    const afterFirstReply = stripVTControlCharacters(tui.output.slice(replyFrameOffset));
    for (const transient of [command, ...mcpTools, thinking, semanticHint, resultsHint]) {
      expect(committedBeforeReply).not.toContain(transient);
      expect(afterFirstReply).not.toContain(transient);
    }
    expect(afterFirstReply).not.toContain("│ ```");
    const firstTranscript = tui.output.slice(firstOffset);
    const workingAt = firstTranscript.indexOf(formatOsc7501("working"));
    expect(workingAt).toBeGreaterThanOrEqual(0);
    expect(firstTranscript.indexOf(formatOsc7501("idle"))).toBeGreaterThan(workingAt);

    for (const [mode, copied, notice] of [
      ["reply", firstReply, "已复制回复到剪贴板"],
      ["code", lastCode, "已复制最后一段代码到剪贴板"],
    ] as const) {
      const copyOffset = tui.output.length;
      terminal.write("/copy " + mode + "\r");
      await waitForFrame(copyOffset, "/copy " + mode + " confirmation", (plain) => plain.includes(notice));
      expect(tui.output.slice(copyOffset)).toContain("\x1b]52;c;" + Buffer.from(copied, "utf8").toString("base64") + "\x07");
    }

    const secondOffset = tui.output.length;
    terminal.write("\x1b[200~" + secondInput + "\x1b[201~");
    const draftFrame = await waitForFrame(secondOffset, "the pasted multiline input with CJK wrapping", (plain) => {
      const lines = plain.split(/\r*\n/u).map((line) => line.trim());
      const start = lines.indexOf("you> " + firstInputRow);
      return start >= 0 && lines[start + 1] === wrappedInputRow && lines[start + 2] === pastedInputRow;
    });
    for (const row of [firstInputRow, wrappedInputRow, pastedInputRow]) {
      expect(draftFrame).toContain(userForeground + row);
    }
    expect(store.listTurns(chatId)).toHaveLength(1);
    terminal.write("\r");
    await waitForFrame(secondOffset, "the second turn's single-line preview", (plain) => plain.includes("assistant> " + secondReply));
    const secondDoneOffset = tui.output.length;
    gates.finishSecond.resolve();
    const secondDoneFrame = await waitForFrame(secondDoneOffset, "the second turn's scrollback commit", (plain) => plain.includes(footer));
    // The line can appear in multiple redraws of the preview, but the final commit must contain it once.
    expect(stripVTControlCharacters(secondDoneFrame).split(secondReply)).toHaveLength(2);
    const committedRows = scrollbackRows(tui.output.slice(firstDoneOffset));
    const plainRows = committedRows.map((row) => stripVTControlCharacters(row).trim());
    const firstFooterRow = plainRows.findIndex((row) => row.startsWith(footer));
    const secondUserRow = plainRows.findIndex((row) => row === "you> " + firstInputRow);
    expect(firstFooterRow).toBeGreaterThanOrEqual(0);
    expect(secondUserRow - 3).toBeGreaterThan(firstFooterRow);
    const separator = "┄".repeat(48);
    expect(plainRows.slice(secondUserRow - 3, secondUserRow)).toEqual(["", separator, ""]);
    expect(committedRows[secondUserRow - 2]).toContain("\x1b[0;2;90m" + separator);
    expect(plainRows.slice(secondUserRow + 1, secondUserRow + 4)).toEqual([wrappedInputRow, pastedInputRow, ""]);
    for (const [offset, row] of [firstInputRow, wrappedInputRow, pastedInputRow].entries()) {
      expect(committedRows[secondUserRow + offset]).toContain(userForeground + row);
    }
    expect(stripVTControlCharacters(tui.output.slice(secondOffset))).not.toContain("正在连接");
    const events = store.listEventsAfter(chatId, 0);
    expect(events.some(({ kind, payload }) => kind === "turn_status" && payload.session_state === "reused"
      && payload.session_reused === true && payload.phase === "thinking")).toBe(true);
    expect(events.filter(({ kind }) => kind === "turn_done").map(({ payload }) => payload.reply_md)).toEqual([firstReply, secondReply]);
    expect(store.listTurns(chatId).map(({ user_text }) => user_text)).toEqual([firstInput, secondInput]);

    const thinkingOffset = tui.output.length;
    terminal.write("/thinking\r");
    await waitForFrame(thinkingOffset, "/thinking output", (plain) => plain.includes("Thinking: summary"));

    const commandPopupOffset = tui.output.length;
    terminal.write("/th");
    await waitForFrame(commandPopupOffset, "the slash command completion", (plain) => plain.includes("▸ /thinking"));
    const modePopupOffset = tui.output.length;
    terminal.write("\t");
    await waitForFrame(modePopupOffset, "the mode completion after Tab", (plain) =>
      plain.includes("you> /thinking") && plain.includes("▸ summary"),
    );
    const modeSelectedOffset = tui.output.length;
    terminal.write("\x1b[B");
    await waitForFrame(modeSelectedOffset, "the highlighted mode after Down", (plain) => plain.includes("▸ on "));
    const completedOffset = tui.output.length;
    terminal.write("\r");
    await waitForFrame(completedOffset, "the completed command after Enter", (plain) => plain.includes("you> /thinking on"));
    const modeChangedOffset = tui.output.length;
    terminal.write("\r");
    await waitForFrame(modeChangedOffset, "the selected thinking mode", (plain) => plain.includes("Thinking: on"));

    createOrcaItem(db, { chatId, title: boardTitle, status: "needs_you" });
    const boardOffset = tui.output.length;
    terminal.write("/board\r");
    await waitForFrame(boardOffset, "/board output from SQLite", (plain) => plain.includes("Needs you (1)") && plain.includes(boardTitle));

    const newOffset = tui.output.length;
    terminal.write("/new e2e-next\r");
    await waitForFrame(newOffset, "/new thread switch", (plain) => plain.includes("Switched to new thread: main:e2e-next"));
    expect(store.getChat("main:e2e-next")).toMatchObject({ bot_id: "main", scope_repo: repoSlug });

    terminal.write("/exit\r");
    expect(await tui.exited).toBe(0);
  } finally {
    for (const gate of Object.values(gates)) gate.resolve();
    await child?.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

rustTest("completes an escaped workspace file and sends the reference through the daemon in a real PTY", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-files-"));
  const workspace = join(root, "workspace");
  const directory = "docs space";
  const filename = "任务 说明.md";
  const chatId = "e2e-inline-file";
  const env = tuiTestEnv(root);
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  let child: ReturnType<typeof spawnTui> | undefined;
  try {
    mkdirSync(join(workspace, directory), { recursive: true });
    writeFileSync(join(workspace, directory, filename), "example attachment\n");
    daemon = await startTestDaemon(env, {
      id: "codex", persistentSession: true,
      async *stream() { yield { kind: "delta", text: "File reference received." }; },
    });
    const tui = child = spawnTui([
      process.execPath, "run", "bin/hc-bot.ts", "tui", ...tuiTestArgs(chatId, "e2e-repo", workspace, daemon.config),
    ], env);
    const { terminal, waitForFrame } = tui;
    await waitForFrame(0, "the Rust prompt with a live WebSocket", (plain) => plain.includes("you>") && / · ws(?: |\r|\n)/u.test(plain));

    const queryOffset = tui.output.length;
    terminal.write("Read @file:ds");
    await waitForFrame(queryOffset, "the fuzzy match for the directory with a space", (plain) => plain.includes("▸ " + directory + "/"));
    const directoryOffset = tui.output.length;
    terminal.write("\t");
    await waitForFrame(directoryOffset, "directory insertion and suggestions inside it", (plain) =>
      plain.split(/[\r\n]+/u).some((row) => row.trimEnd() === "you> Read @file:docs\\ space/")
      && plain.includes("▸ " + directory + "/" + filename),
    );

    const nestedOffset = tui.output.length;
    terminal.write("任说");
    await waitForFrame(nestedOffset, "fuzzy matching inside the escaped directory", (plain) =>
      plain.includes("you> Read @file:docs\\ space/任说") && plain.includes("▸ " + directory + "/" + filename),
    );
    const expected = "Read @file:docs\\ space/任务\\ 说明.md";
    const fileOffset = tui.output.length;
    terminal.write("\t");
    await waitForFrame(fileOffset, "the inserted escaped file reference", (plain) => plain.includes("you> " + expected + " "));

    const sendOffset = tui.output.length;
    terminal.write("\r");
    await waitForFrame(sendOffset, "the completed turn for the escaped file", (plain) => plain.includes("[codex · e2e-model · "));
    expect(daemon.store.listTurns(chatId).map(({ user_text }) => user_text)).toEqual([expected]);
    terminal.write("/exit\r");
    expect(await tui.exited).toBe(0);
  } finally {
    await child?.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

const fakeYazi = String.raw`#!/bin/sh
set -eu
fail() { printf 'fake yazi: %s\n' "$1" >&2; exit 1; }
[ -t 0 ] && [ -t 1 ] && [ -t 2 ] || fail 'expected three TTY descriptors'
[ "$(pwd -P)" = "$EXPECTED_WORKSPACE" ] || fail 'unexpected working directory'
[ "$#" -eq 5 ] && [ "$2" = --chooser-file ] && [ "$4" = --cwd-file ] || fail 'unexpected arguments'
start_path=$(cd "$1" && pwd -P) || fail 'invalid start path'
case "$start_path" in
  "$EXPECTED_WORKSPACE"|"$EXPECTED_WORKSPACE/docs space") ;;
  *) fail 'unexpected start path' ;;
esac

# Test both cooked handoff and defensive restoration after a child leaves modes enabled.
stty_state=$(stty -a)
printf '%s\n' "$stty_state" | grep -Eq '(^|[[:space:]])icanon([[:space:];]|$)' || fail 'expected canonical input'
printf '%s\n' "$stty_state" | grep -Eq '(^|[[:space:]])echo([[:space:];]|$)' || fail 'expected restored echo'
stty -echo
printf '\033[?1049h\033[?1000h\033[?1004h\033[?25l'
printf 'fake yazi ready [%s]\n' "$start_path"
IFS= read -r key
printf 'fake yazi read [%s]\n' "$key"
case "$key" in
  pick)
    printf '%s\n' "$EXPECTED_WORKSPACE/$PICKER_SELECTED_FILE" "$EXPECTED_WORKSPACE/notes.txt" > "$3"
    printf '%s\n' "$start_path" > "$5"
    ;;
  cancel) printf '%s\n' "$start_path" > "$5" ;;
  interrupt) stty raw -echo; kill -TERM "$$" ;;
  *) fail 'unexpected keyboard input' ;;
esac
`;

rustTest("hands the PTY to yazi while the daemon finishes a streamed reply, then restores the draft", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-picker-"));
  const workspace = join(root, "workspace");
  const folder = join(workspace, "docs space");
  const chatId = "e2e-picker";
  const firstInput = "Reply while I browse";
  const firstDelta = "First picker reply line.";
  const secondDelta = "Second picker reply line.";
  const releaseFirstDelta = Promise.withResolvers<void>();
  const releaseSecondDelta = Promise.withResolvers<void>();
  const secondDraft = "Keep this draft";
  const expectedDraft = secondDraft + " @file:docs\\ space/任务\\ 说明.md @file:notes.txt";
  const env = tuiTestEnv(root);
  const executable = join(root, "fake yazi");
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  let child: ReturnType<typeof spawnTui> | undefined;
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "任务 说明.md"), "picker example\n");
    writeFileSync(join(workspace, "notes.txt"), "second example\n");
    writeFileSync(executable, fakeYazi, { mode: 0o755 });
    const canonicalWorkspace = realpathSync(workspace);
    const canonicalFolder = realpathSync(folder);
    env.EXPECTED_WORKSPACE = canonicalWorkspace;
    env.PICKER_SELECTED_FILE = "docs space/任务 说明.md";
    env.HERDR_BOT_YAZI_BIN = executable;

    daemon = await startTestDaemon(env, {
      id: "codex", persistentSession: true,
      async *stream({ userText }) {
        if (userText !== firstInput) {
          yield { kind: "delta", text: "Draft received." };
          return;
        }
        yield { kind: "session_status", state: "cold_start" };
        await releaseFirstDelta.promise;
        yield { kind: "delta", text: firstDelta + "\n\n" };
        await releaseSecondDelta.promise;
        yield { kind: "delta", text: secondDelta };
      },
    });
    const { config, store } = daemon;
    const tui = child = spawnTui([
      process.execPath, "run", "bin/hc-bot.ts", "tui", ...tuiTestArgs(chatId, "e2e-repo", workspace, config),
    ], env);
    const { terminal, waitFor, waitForFrame } = tui;
    await waitForFrame(0, "the Rust prompt with a live WebSocket", (plain) => plain.includes("you>") && / · ws(?: |\r|\n)/u.test(plain));

    const sendOffset = tui.output.length;
    terminal.write(firstInput + "\r");
    await waitForFrame(sendOffset, "the active turn", (plain) => plain.includes("正在连接"));
    const draftOffset = tui.output.length;
    terminal.write(secondDraft);
    await waitForFrame(draftOffset, "the draft during generation", (plain) => plain.includes("you> " + secondDraft));

    function waitForPicker(offset: number, start: string): Promise<number> {
      return waitFor("fake yazi to be ready in " + start, () => {
        const ready = "fake yazi ready [" + start + "]\r\n";
        const startOffset = tui.output.indexOf(ready, offset);
        return startOffset < 0 ? undefined : startOffset + ready.length;
      });
    }

    const pickOffset = tui.output.length;
    terminal.write("\x0f");
    const readyAt = await waitForPicker(pickOffset, canonicalWorkspace);
    expect(tui.output.slice(pickOffset, readyAt)).toContain("\x1b[?2004l");
    releaseFirstDelta.resolve();
    await waitFor("the daemon to persist the first delta while yazi reads stdin", () =>
      store.listEventsAfter(chatId, 0).find(({ kind, payload }) => kind === "delta" && payload.text === firstDelta + "\n\n"),
    );
    releaseSecondDelta.resolve();
    const done = await waitFor("the daemon to finish the turn before yazi exits", () =>
      store.listEventsAfter(chatId, 0).find(({ kind }) => kind === "turn_done"),
    );
    expect(done.payload.reply_md).toBe(firstDelta + "\n\n" + secondDelta);
    // Give the WebSocket reader time to process both deltas and the final event with the chooser still open.
    await Bun.sleep(200);
    expect(tui.output.slice(readyAt)).toBe("");

    terminal.write("pick\r");
    const resumedFrame = await waitForFrame(readyAt, "the streamed response and the draft with both selected files", (plain) =>
      plain.includes(secondDelta) && plain.includes("[codex · e2e-model · ") && plain.includes("you> " + expectedDraft),
    );
    const resumedAt = tui.output.indexOf(resumedFrame, readyAt);
    const resumed = tui.output.slice(readyAt, resumedAt);
    expect(resumed.startsWith("fake yazi read [pick]\r\n")).toBe(true);
    for (const sequence of ["\x1b[?1049l", "\x1b[?1000l", "\x1b[?1004l", "\x1b[?25h", "\x1b[?2004h"]) {
      expect(resumed).toContain(sequence);
    }
    await waitFor("one idle OSC after the restored frame", () =>
      tui.output.indexOf(formatOsc7501("idle"), resumedAt + resumedFrame.length) >= 0 ? true : undefined,
    );
    const replyRows = scrollbackRows(resumedFrame).map((row) => stripVTControlCharacters(row).trim());
    expect(replyRows.filter((row) => row === "assistant> " + firstDelta)).toHaveLength(1);
    expect(replyRows.filter((row) => row === secondDelta)).toHaveLength(1);

    const draftSendOffset = tui.output.length;
    terminal.write("\r");
    await waitForFrame(draftSendOffset, "completed turn for the picker draft", (plain) => plain.includes("[codex · e2e-model · "));
    expect(store.listTurns(chatId).map(({ user_text }) => user_text)).toEqual([firstInput, expectedDraft]);

    const slashOffset = tui.output.length;
    terminal.write("/files docs space\r");
    const slashReadyAt = await waitForPicker(slashOffset, canonicalFolder);
    terminal.write("cancel\r");
    await waitForFrame(slashReadyAt, "the empty prompt after /files cancellation", (plain) => /(?:^|\r|\n)you> *$/u.test(plain));

    const cancelDraft = "Draft survives cancellation";
    const cancelDraftOffset = tui.output.length;
    terminal.write(cancelDraft);
    await waitForFrame(cancelDraftOffset, "the draft before cancellation", (plain) => plain.includes("you> " + cancelDraft));
    terminal.write("\x0f");
    const cancelReadyAt = await waitForPicker(cancelDraftOffset, canonicalFolder);
    terminal.write("cancel\r");
    await waitForFrame(cancelReadyAt, "the unchanged draft after cancellation", (plain) =>
      plain.includes("you> " + cancelDraft) && !plain.includes("Error:") && !plain.includes("@file:"),
    );

    const interruptOffset = tui.output.length;
    terminal.write("\x0f");
    const interruptReadyAt = await waitForPicker(interruptOffset, canonicalFolder);
    terminal.write("interrupt\r");
    await waitForFrame(interruptReadyAt, "the restored draft after a child exited on a signal", (plain) =>
      plain.includes("Error:") && plain.includes("yazi") && plain.includes("you> " + cancelDraft),
    );
    const replyTranscript = stripVTControlCharacters(scrollbackRows(tui.output.slice(readyAt)).join(""));
    expect(replyTranscript.split(firstDelta)).toHaveLength(2);
    expect(replyTranscript.split(secondDelta)).toHaveLength(2);
    expect(store.listTurns(chatId)).toHaveLength(2);
    terminal.write("\x03/exit\r");
    expect(await tui.exited).toBe(0);
  } finally {
    releaseFirstDelta.resolve();
    releaseSecondDelta.resolve();
    await child?.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

rustTest("recovers the same draft and bracketed paste when yazi is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-missing-yazi-"));
  const chatId = "e2e-missing-yazi";
  const draft = "Draft with no yazi";
  const env = { ...tuiTestEnv(root), HERDR_BOT_YAZI_BIN: join(root, "missing", "yazi") };
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  let child: ReturnType<typeof spawnTui> | undefined;
  try {
    daemon = await startTestDaemon(env, {
      id: "codex", persistentSession: true,
      async *stream() { yield { kind: "delta", text: "Input still works." }; },
    });
    const tui = child = spawnTui([
      process.execPath, "run", "bin/hc-bot.ts", "tui", ...tuiTestArgs(chatId, "e2e-repo", root, daemon.config),
    ], env);
    const { terminal, waitForFrame } = tui;
    await waitForFrame(0, "the Rust prompt", (plain) => plain.includes("you>"));
    terminal.write(draft);
    await waitForFrame(0, "the draft before opening the missing chooser", (plain) => plain.includes("you> " + draft));

    const missingOffset = tui.output.length;
    terminal.write("\x0f");
    await waitForFrame(missingOffset, "the missing executable error and the restored draft", (plain) =>
      plain.includes("Error:") && plain.includes("yazi") && plain.includes("@file:") && plain.includes("you> " + draft),
    );
    expect(tui.output.slice(missingOffset)).toContain("\x1b[?2004h");

    const pasteOffset = tui.output.length;
    terminal.write("\x1b[200~\nafter recovery\x1b[201~");
    await waitForFrame(pasteOffset, "the multiline pasted draft after restoring raw mode", (plain) =>
      plain.includes("you> " + draft) && plain.includes("     after recovery"),
    );
    expect(daemon.store.listTurns(chatId)).toHaveLength(0);
    terminal.write("\r");
    await waitForFrame(pasteOffset, "the completed turn after recovery", (plain) => plain.includes("[codex · e2e-model · "));
    expect(daemon.store.listTurns(chatId).map(({ user_text }) => user_text)).toEqual([draft + "\nafter recovery"]);

    terminal.write("/exit\r");
    expect(await tui.exited).toBe(0);
  } finally {
    await child?.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

const fakeEditor = String.raw`#!/bin/sh
set -eu
fail() { printf 'fake editor: %s\n' "$1" >&2; exit 1; }
[ -t 0 ] && [ -t 1 ] && [ -t 2 ] || fail 'expected three TTY descriptors'
[ "$(pwd -P)" = "$EXPECTED_EDITOR_WORKSPACE" ] || fail 'unexpected working directory'
[ "$#" -eq 2 ] && [ "$1" = --flag ] || fail 'expected --flag and a single path argument'
target=$2
expected_path=$(cat "$EDITOR_FIXTURE_DIR/target")
if [ -n "$expected_path" ]; then
  [ "$target" = "$expected_path" ] || fail "unexpected path [$target]"
else
  case "$target" in /*.md) ;; *) fail 'expected an absolute Markdown draft path' ;; esac
  [ -f "$target" ] || fail 'missing draft file'
fi
if [ -e "$target" ]; then
  cmp -s "$target" "$EDITOR_FIXTURE_DIR/original" || fail 'unexpected initial content'
else
  [ ! -s "$EDITOR_FIXTURE_DIR/original" ] || fail 'missing file with expected content'
fi

stty_state=$(stty -a)
printf '%s\n' "$stty_state" | grep -Eq '(^|[[:space:]])icanon([[:space:];]|$)' || fail 'expected canonical input'
printf '%s\n' "$stty_state" | grep -Eq '(^|[[:space:]])echo([[:space:];]|$)' || fail 'expected restored echo'
stty -echo
printf '\033[?1049h\033[?1000h\033[?1004h\033[?25l'
printf 'fake editor ready [%s]\n' "$target"
IFS= read -r action
printf 'fake editor read [%s]\n' "$action"
stty raw -echo
case "$action" in
  unchanged) exit 0 ;;
  save|fail|signal)
    cat "$EDITOR_FIXTURE_DIR/updated" > "$target.new"
    mv "$target.new" "$target"
    ;;
  *) fail 'unexpected keyboard input' ;;
esac
case "$action" in
  fail) exit 17 ;;
  signal) kill -TERM "$$" ;;
esac
`;

function setupFakeEditor(root: string) {
  const workspacePath = join(root, "workspace");
  mkdirSync(workspacePath);
  const workspace = realpathSync(workspacePath);
  const executable = join(root, "fake terminal editor");
  writeFileSync(executable, fakeEditor, { mode: 0o755 });
  const env = {
    ...tuiTestEnv(root),
    HERDR_BOT_EDITOR: '"' + executable + '" --flag',
    EXPECTED_EDITOR_WORKSPACE: workspace,
    EDITOR_FIXTURE_DIR: root,
    TMPDIR: root,
  };

  async function open(tui: ReturnType<typeof spawnTui>, trigger: string, original: string, updated: string, target = "") {
    writeFileSync(join(root, "original"), original);
    writeFileSync(join(root, "updated"), updated);
    writeFileSync(join(root, "target"), target);
    const offset = tui.output.length;
    tui.terminal.write(trigger);
    const ready = await tui.waitFor("the fake editor to read from the PTY", () => {
      const match = /fake editor ready \[([^\r\n]+)\]\r\n/u.exec(tui.output.slice(offset));
      return match?.[1] ? { end: offset + match.index + match[0].length, path: match[1] } : undefined;
    });
    expect(tui.output.slice(offset, ready.end)).toContain("\x1b[?2004l");
    return ready;
  }

  return { workspace, env, open };
}

rustTest("edits drafts in the PTY during a streamed reply and recovers the input after editor exit", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-edit-draft-"));
  const chatId = "e2e-edit-draft";
  const footer = "[codex · e2e-model · ";
  const scenarios = [
    { label: "第一轮", original: "  原始草稿\n保留行尾  \n", updated: "第一版回填", finishWhileEditing: false },
    { label: "第二轮", original: "  再次编辑草稿  ", updated: "第二版回填", finishWhileEditing: true },
  ].map((scenario) => ({
    ...scenario,
    input: "Stream " + scenario.label,
    opening: scenario.label + "中文回复",
    liveTail: scenario.label + "末段",
    deliver: Promise.withResolvers<void>(),
    finish: Promise.withResolvers<void>(),
  }));
  const middle = "继续输出。\n\n";
  const ending = "结束。";
  const submitted: string[] = [];
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  let child: ReturnType<typeof spawnTui> | undefined;
  try {
    const fake = setupFakeEditor(root);
    daemon = await startTestDaemon(fake.env, {
      id: "codex", persistentSession: true,
      async *stream({ userText }) {
        const scenario = scenarios.find(({ input }) => input === userText);
        if (!scenario) {
          yield { kind: "delta", text: "Draft received." };
          return;
        }
        yield { kind: "delta", text: scenario.opening };
        await scenario.deliver.promise;
        yield { kind: "delta", text: middle };
        yield { kind: "delta", text: scenario.liveTail };
        await scenario.finish.promise;
        yield { kind: "delta", text: ending };
      },
    });
    const { config, store } = daemon;
    const tui = child = spawnTui([
      process.execPath, "run", "bin/hc-bot.ts", "tui", ...tuiTestArgs(chatId, "e2e-repo", fake.workspace, config),
    ], fake.env);
    const { terminal, waitFor, waitForFrame } = tui;
    await waitForFrame(0, "the Rust prompt with a live WebSocket", (plain) => plain.includes("you>") && / · ws(?: |\r|\n)/u.test(plain));

    function expectSubmitted() {
      expect(store.listTurns(chatId).map(({ user_text }) => user_text)).toEqual(submitted);
    }

    async function sendDraft(text: string) {
      const offset = tui.output.length;
      terminal.write("\r");
      await waitForFrame(offset, "the reply to the manually submitted draft", (plain) =>
        plain.includes("Draft received.") && plain.includes(footer),
      );
      submitted.push(text);
      expectSubmitted();
    }

    for (const scenario of scenarios) {
      const turnOffset = tui.output.length;
      terminal.write(scenario.input + "\r");
      await waitForFrame(turnOffset, "the streamed reply before editing", (plain) =>
        plain.includes("assistant> " + scenario.opening),
      );
      submitted.push(scenario.input);
      const draftOffset = tui.output.length;
      terminal.write("\x1b[200~" + scenario.original + "\x1b[201~");
      await waitForFrame(draftOffset, "the draft during generation", (plain) =>
        plain.includes("you> " + scenario.original.split("\n", 1)[0]),
      );
      const ready = await fake.open(tui, "\x07", scenario.original, scenario.updated);
      scenario.deliver.resolve();
      await waitFor("the daemon to stream the rest of the reply while the editor reads the PTY", () =>
        store.listEventsAfter(chatId, 0).find(({ kind, payload }) => kind === "delta" && payload.text === scenario.liveTail),
      );
      const reply = scenario.opening + middle + scenario.liveTail + ending;
      if (scenario.finishWhileEditing) {
        scenario.finish.resolve();
        await waitFor("the daemon to finish the turn with the editor still open", () =>
          store.listEventsAfter(chatId, 0).find(({ kind, payload }) => kind === "turn_done" && payload.reply_md === reply),
        );
      }
      // Let the connected WebSocket reader handle the persisted events while the child is blocked.
      await Bun.sleep(200);
      expect(tui.output.slice(ready.end)).toBe("");

      terminal.write("save\r");
      const restoredFrame = await waitForFrame(ready.end, "the buffered reply and edited draft after TTY recovery", (plain) =>
        plain.includes("you> " + scenario.updated)
        && plain.includes(scenario.opening + middle.trimEnd())
        && plain.includes(scenario.liveTail)
        && plain.includes(footer) === scenario.finishWhileEditing,
      );
      const restoredAt = tui.output.indexOf(restoredFrame, ready.end);
      const recovery = tui.output.slice(ready.end, restoredAt);
      expect(recovery.startsWith("fake editor read [save]\r\n")).toBe(true);
      for (const sequence of ["\x1b[?1049l", "\x1b[?1000l", "\x1b[?1004l", "\x1b[?25h", "\x1b[?2004h"]) {
        expect(recovery).toContain(sequence);
      }
      const status = formatOsc7501(scenario.finishWhileEditing ? "idle" : "working");
      await waitFor("the restored OSC status", () =>
        tui.output.indexOf(status, restoredAt + restoredFrame.length) >= 0 ? true : undefined,
      );
      expect(existsSync(ready.path)).toBe(false);
      expectSubmitted();

      if (!scenario.finishWhileEditing) {
        const blockedOffset = tui.output.length;
        terminal.write("\r");
        await waitForFrame(blockedOffset, "the edited draft is preserved during an active reply", (plain) =>
          plain.includes("当前回复进行中") && plain.includes("you> " + scenario.updated),
        );
        expectSubmitted();
        const finishOffset = tui.output.length;
        scenario.finish.resolve();
        await waitForFrame(finishOffset, "the final streamed reply after TTY recovery", (plain) =>
          plain.includes(scenario.liveTail + ending) && plain.includes(footer),
        );
      }
      const replyRows = scrollbackRows(tui.output.slice(turnOffset)).map((row) => stripVTControlCharacters(row).trim());
      expect(replyRows.filter((row) => row.includes(scenario.opening) || row.includes(scenario.liveTail))).toEqual([
        "assistant> " + scenario.opening + middle.trimEnd(),
        scenario.liveTail + ending,
      ]);
      await sendDraft(scenario.updated);
    }

    const preserved = "保留原稿";
    const preservedOffset = tui.output.length;
    terminal.write(preserved + "\x01");
    await waitForFrame(preservedOffset, "the draft before a cancelled edit", (plain) => plain.includes("you> " + preserved));
    for (const action of ["unchanged", "fail", "signal"]) {
      const ready = await fake.open(tui, "\x07", preserved, "不应回填");
      terminal.write(action + "\r");
      await waitForFrame(ready.end, "the preserved draft after editor " + action, (plain) =>
        plain.includes("you> " + preserved) && plain.includes("Error:") === (action !== "unchanged"),
      );
      expect(existsSync(ready.path)).toBe(false);
    }
    const cursorOffset = tui.output.length;
    terminal.write(">");
    await waitForFrame(cursorOffset, "the cursor is still at the start of the preserved draft", (plain) =>
      plain.includes("you> >" + preserved),
    );

    const empty = await fake.open(tui, "\x07", ">" + preserved, "");
    terminal.write("save\r");
    await waitForFrame(empty.end, "an empty draft after saving an empty file", (plain) => /(?:^|\r|\n)you> *$/u.test(plain));
    const pasteOffset = tui.output.length;
    terminal.write("\x1b[200~粘贴已恢复\n第二行\x1b[201~");
    await waitForFrame(pasteOffset, "the multiline draft pasted after TTY recovery", (plain) =>
      plain.includes("you> 粘贴已恢复") && plain.includes("     第二行"),
    );
    expectSubmitted();
    await sendDraft("粘贴已恢复\n第二行");

    terminal.write("/exit\r");
    expect(await tui.exited).toBe(0);
  } finally {
    for (const { deliver, finish } of scenarios) {
      deliver.resolve();
      finish.resolve();
    }
    await child?.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

rustTest("opens and creates workspace files with /edit and starts an empty draft with bare /edit", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-rust-tui-edit-file-"));
  const chatId = "e2e-edit-file";
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  let child: ReturnType<typeof spawnTui> | undefined;
  try {
    const fake = setupFakeEditor(root);
    const directory = "文档 space";
    const relative = directory + "/任务 说明.md";
    const target = join(fake.workspace, relative);
    mkdirSync(join(fake.workspace, directory));
    daemon = await startTestDaemon(fake.env, {
      id: "codex", persistentSession: true,
      async *stream() { yield { kind: "delta", text: "Draft received." }; },
    });
    const tui = child = spawnTui([
      process.execPath, "run", "bin/hc-bot.ts", "tui", ...tuiTestArgs(chatId, "e2e-repo", fake.workspace, daemon.config),
    ], fake.env);
    const { terminal, waitForFrame } = tui;
    await waitForFrame(0, "the Rust prompt with a live WebSocket", (plain) => plain.includes("you>") && / · ws(?: |\r|\n)/u.test(plain));

    expect(existsSync(target)).toBe(false);
    const created = "# 新建文档\n";
    const create = await fake.open(tui, "/edit " + relative + "\r", "", created, target);
    terminal.write("save\r");
    await waitForFrame(create.end, "the file creation confirmation", (plain) => plain.includes("Edited " + relative + "."));
    expect(readFileSync(target, "utf8")).toBe(created);

    const queryOffset = tui.output.length;
    terminal.write("Read @file:文档\\ space/任说");
    await waitForFrame(queryOffset, "completion from the refreshed workspace index", (plain) => plain.includes("▸ " + relative));
    const completionOffset = tui.output.length;
    terminal.write("\t");
    await waitForFrame(completionOffset, "the new file inserted with escaped spaces", (plain) =>
      plain.includes("you> Read @file:文档\\ space/任务\\ 说明.md "),
    );

    const revised = "# 已更新文档\n新的一行\n";
    const edit = await fake.open(tui, '\x03/edit "' + relative + '"\r', created, revised, target);
    terminal.write("save\r");
    await waitForFrame(edit.end, "the existing file edit confirmation", (plain) => plain.includes("Edited " + relative + "."));
    expect(readFileSync(target, "utf8")).toBe(revised);

    const draft = await fake.open(tui, "/edit\r", "", "从空草稿开始\n草稿第二行");
    terminal.write("save\r");
    await waitForFrame(draft.end, "the draft created by bare /edit", (plain) =>
      plain.includes("you> 从空草稿开始") && plain.includes("     草稿第二行"),
    );
    expect(daemon.store.listTurns(chatId)).toHaveLength(0);

    const directoryOffset = tui.output.length;
    terminal.write("\x03/edit " + directory + "\r");
    await waitForFrame(directoryOffset, "the directory path error", (plain) => plain.includes("Error:") && plain.includes(directory));
    expect(tui.output.slice(directoryOffset)).not.toContain("\x1b[?2004l");
    terminal.write("\x03/exit\r");
    expect(await tui.exited).toBe(0);
  } finally {
    await child?.close();
    await daemon?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
