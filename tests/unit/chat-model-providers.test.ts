import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgyStreamJsonModelProvider, BrainEngine, ClaudeStreamJsonModelProvider, CodexExecJsonModelProvider,
  createProviderRegistry, DeterministicStreamModelProvider, ProviderRegistry,
} from "../../src/chat/brain.ts";
import { InboundHub } from "../../src/chat/channel.ts";
import { claudeStreamArgs } from "../../src/chat/cli-adapters.ts";
import { InMemoryChatStore, type ModelProvider, type ModelStreamChunk, type ModelStreamRequest } from "../../src/chat/contracts.ts";
import { loadConfig, modelConfigSchema, resolveGatewayConfig, writeModelSelection } from "../../src/core/config.ts";

const request: ModelStreamRequest = {
  chatId: "test", turnId: "turn", model: "chosen-model", frozenPrefix: "Fixed instructions", prefixHash: "hash",
  frozenMemoryEpoch: 1, dynamicContext: "Context", contextRefs: [], recalledMemories: [],
  history: [{ role: "user", content: "Earlier prompt" }, { role: "assistant", content: "Earlier reply" }], userText: "当前问题",
};

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "herdr-bot-model-test-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function mockCli(body: string): string {
  const script = join(root, "model.ts");
  const binary = join(root, "model");
  writeFileSync(binary, "#!/bin/sh\nexec " + shellQuote(process.execPath) + " " + shellQuote(script) + ' "$@"\n', { mode: 0o700 });
  writeFileSync(script, [
    'import { writeFileSync } from "node:fs";',
    'const argv = process.argv.slice(2);',
    'const input = await Bun.stdin.text();',
    'writeFileSync(new URL("./invocation.json", import.meta.url), JSON.stringify({ argv, input, pid: process.pid }));',
    'const frame = (value) => JSON.stringify(value) + "\\n";',
    'const emit = (value) => process.stdout.write(frame(value));',
    body,
  ].join("\n"));
  return binary;
}

function invocation(): { argv: string[]; input: string; pid: number } {
  return JSON.parse(readFileSync(join(root, "invocation.json"), "utf8"));
}

function startTurn(modelProvider: ModelProvider) {
  const store = new InMemoryChatStore();
  const brain = new BrainEngine({ store, hub: new InboundHub(), modelProvider });
  const queued = brain.enqueueTurn({ chat_id: "test", client_msg_id: "msg", text: request.userText, model: request.model });
  return { brain, queued, events: () => store.listEventsAfter("test", 0) };
}

async function collect(provider: ModelProvider, input = request): Promise<ModelStreamChunk[]> {
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of provider.stream(input)) chunks.push(chunk);
  return chunks;
}

it("batches Claude thinking before the reply, decodes split UTF-8, and preserves phases on model updates", async () => {
  const binary = mockCli(String.raw`
    emit({ type: "system", subtype: "init", model: "cli-initial" });
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "answer" } } });
    process.stdout.write(["先检查", "上下文"].map((thinking) => frame({
      type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
    })).join(""));
    const delta = Buffer.from(frame({ type: "stream_event", event: {
      type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "你好" },
    } }));
    const split = delta.indexOf(Buffer.from("你")) + 1;
    process.stdout.write(delta.subarray(0, split));
    await Bun.sleep(30);
    process.stdout.write(delta.subarray(split));
    emit({ type: "assistant", message: { id: "answer", model: "cli-runtime", content: [
      { type: "thinking", thinking: "先检查上下文" }, { type: "text", text: "你好！" },
    ] } });
    emit({ type: "result", result: "你好！", is_error: false });
  `);
  const { queued, events } = startTurn(new ClaudeStreamJsonModelProvider({ binary }));
  const finished = await queued.done;

  expect(finished.status).toBe("succeeded");
  expect(finished.reply_md).toBe("你好！");
  const transcript = events();
  const done = transcript.at(-1)?.payload;
  const thinkingMs = done?.thinking_ms;
  expect(typeof thinkingMs).toBe("number");
  expect(Number(thinkingMs)).toBeGreaterThanOrEqual(0);
  const stateless = { session_state: "stateless", session_reused: false };
  expect(transcript.slice(1, -1).map(({ kind, payload }) => ({ kind, payload }))).toEqual([
    { kind: "turn_status", payload: { status: "running", phase: "recalling", provider: "claude", model: "chosen-model" } },
    { kind: "turn_status", payload: { status: "running", phase: "starting", provider: "claude", model: "chosen-model", recalled_count: 0, ...stateless } },
    { kind: "turn_status", payload: { status: "running", phase: "starting", provider: "claude", model: "cli-initial", recalled_count: 0, ...stateless } },
    { kind: "turn_status", payload: { status: "running", phase: "thinking", provider: "claude", model: "cli-initial", recalled_count: 0, ...stateless } },
    { kind: "thinking_delta", payload: { text: "先检查上下文", index: 0 } },
    { kind: "turn_status", payload: { status: "running", phase: "streaming", provider: "claude", model: "cli-initial", recalled_count: 0, thinking_ms: thinkingMs, ...stateless } },
    { kind: "delta", payload: { text: "你好", index: 0 } },
    { kind: "turn_status", payload: { status: "running", phase: "streaming", provider: "claude", model: "cli-runtime", recalled_count: 0, ...stateless } },
    { kind: "delta", payload: { text: "！", index: 1 } },
  ]);
  expect(transcript.at(-1)?.kind).toBe("turn_done");
  expect(done).toEqual({
    status: "succeeded", provider: "claude", model: "cli-runtime", reply_md: "你好！",
    recalled_count: 0, thinking_md: "先检查上下文", thinking_ms: thinkingMs,
    duration_ms: done?.duration_ms, prefix_hash: done?.prefix_hash,
    frozen_memory_epoch: 1,
  });
  expect(Number(done?.duration_ms)).toBeGreaterThanOrEqual(Number(thinkingMs));
  expect(done?.prefix_hash).toBeDefined();
  const { argv, input } = invocation();
  expect(argv.slice(0, -1)).toEqual([
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-prompts", "none", "--tools", "", "--no-session-persistence", "--settings", '{"disableAllHooks":true}',
    "--strict-mcp-config", "--model", "chosen-model",
    "--append-system-prompt",
  ]);
  expect(argv.at(-1)).toContain("SOUL");
  expect(JSON.parse(input)).toEqual({ type: "user", message: { role: "user", content: [{ type: "text", text: "当前问题" }] } });
});

it("falls back to Claude assistant thinking blocks when the CLI emits no thinking partials", async () => {
  const binary = mockCli(String.raw`
    emit({ type: "assistant", message: { model: "claude-actual", content: [
      { type: "thinking", thinking: "检查" }, { type: "thinking", thinking: "完成" }, { type: "text", text: "结果" },
    ] } });
    emit({ type: "result", result: "结果" });
  `);
  expect(await collect(new ClaudeStreamJsonModelProvider({ binary }))).toEqual([
    { kind: "meta", provider: "claude", model: "claude-actual" },
    { kind: "thinking_delta", text: "检查完成" }, { kind: "delta", text: "结果" },
  ]);
});

it("deduplicates Claude partial thinking per assistant message and emits later snapshots", async () => {
  const binary = mockCli(String.raw`
    const tool = { type: "tool_use", id: "read", name: "Read" };
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "first" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先检查" } } });
    emit({ type: "assistant", message: { id: "first", content: [{ type: "thinking", thinking: "先检查" }, tool] } });
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read" }] } });
    emit({ type: "assistant", message: { id: "second", content: [{ type: "thinking", thinking: "已检查" }] } });
    emit({ type: "assistant", message: { id: "third", content: [
      { type: "thinking", thinking: "整理" }, { type: "text", text: "结果" },
    ] } });
    emit({ type: "result", result: "结果" });
  `);
  expect(await collect(new ClaudeStreamJsonModelProvider({ binary }))).toEqual([
    { kind: "thinking_delta", text: "先检查" },
    { kind: "tool_event", payload: { id: "read", tool: "Read", state: "running" } },
    { kind: "tool_event", payload: { id: "read", tool: "Read", state: "done" } },
    { kind: "thinking_delta", text: "已检查" },
    { kind: "thinking_delta", text: "整理" },
    { kind: "delta", text: "结果" },
  ]);
});

it("builds exact Claude tool arguments with and without an MCP config or extra rules", () => {
  const mcpConfigPath = join(root, ".mcp.json");
  const missingPath = join(root, "missing.json");
  writeFileSync(mcpConfigPath, '{"mcpServers":{}}');
  const extra = [
    " Bash(km --version) ", "Read", "Bash(km get *)", "mcp__herdr-bot__*", "Bash(km --version)", "Read(/docs/*)",
  ];
  const cases = [
    { path: missingPath, extraAllowedTools: [], expected: ["--tools", ""] },
    { path: mcpConfigPath, extraAllowedTools: [], expected: [
      "--mcp-config", mcpConfigPath, "--allowedTools", "Read,Glob,Grep,mcp__herdr-bot__*",
    ] },
    { path: mcpConfigPath, extraAllowedTools: extra, expected: [
      "--mcp-config", mcpConfigPath, "--allowedTools", "Read,Glob,Grep,mcp__herdr-bot__*,Bash(km --version),Bash(km get *),Read(/docs/*)",
    ] },
    { path: missingPath, extraAllowedTools: extra, expected: [
      "--tools", "Bash,Read", "--allowedTools", "Bash(km --version),Read,Bash(km get *),mcp__herdr-bot__*,Read(/docs/*)",
    ] },
    { path: missingPath, extraAllowedTools: ["mcp__herdr-bot__*"], expected: [
      "--tools", "", "--allowedTools", "mcp__herdr-bot__*",
    ] },
  ];
  for (const { path, extraAllowedTools, expected } of cases) {
    expect(claudeStreamArgs("sonnet", "prefix", { mcpConfigPath: path, extraAllowedTools })).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--permission-prompts", "none", ...expected, "--no-session-persistence", "--settings", '{"disableAllHooks":true}',
      "--strict-mcp-config", "--model", "sonnet", "--append-system-prompt", "prefix",
    ]);
  }
});

it("combines Claude partial and assistant tool frames without duplicating starts", async () => {
  const binary = mockCli(String.raw`
    const read = { type: "tool_use", id: "read", name: "Read", input: { file_path: "fixture.md" } };
    const grep = { type: "tool_use", id: "grep", name: "Grep", input: { pattern: "fixture" } };
    const bash = { type: "tool_use", id: "bash", name: "Bash", input: { command: "pwd" } };
    emit({ type: "stream_event", event: { type: "content_block_start", content_block: read } });
    emit({ type: "assistant", message: { content: [read, grep, bash] } });
    emit({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "untracked" },
      { type: "tool_result", tool_use_id: "read" },
      { type: "tool_result", tool_use_id: "grep", is_error: true },
      { type: "tool_result", tool_use_id: "bash" },
    ] } });
    emit({ type: "result", result: "done" });
  `);
  expect(await collect(new ClaudeStreamJsonModelProvider({ binary }))).toEqual([
    { kind: "tool_event", payload: { id: "read", tool: "Read", state: "running" } },
    { kind: "tool_event", payload: { id: "grep", tool: "Grep", state: "running" } },
    { kind: "tool_event", payload: { id: "bash", tool: "Bash", tool_kind: "command_execution", summary: "pwd", state: "running" } },
    { kind: "tool_event", payload: { id: "read", tool: "Read", state: "done" } },
    { kind: "tool_event", payload: { id: "grep", tool: "Grep", state: "error" } },
    { kind: "tool_event", payload: { id: "bash", tool: "Bash", tool_kind: "command_execution", state: "done" } },
    { kind: "delta", text: "done" },
  ]);
});

it("uses the Claude Carbon adapter ID, fallback, and merged proxy exclusions", async () => {
  const binary = mockCli(String.raw`
    const { NO_PROXY, no_proxy, LITELLM_LOCAL_MODEL_COST_MAP, HERDR_BOT_TEST_ENV } = process.env;
    writeFileSync(new URL("./carbon-env.json", import.meta.url), JSON.stringify({
      NO_PROXY, no_proxy, LITELLM_LOCAL_MODEL_COST_MAP, HERDR_BOT_TEST_ENV,
    }));
    emit({ type: "system", subtype: "init", model: "carbon-actual" });
    emit({ type: "result", result: "Carbon ready" });
  `);
  const fallbacks: (string | undefined)[] = [];
  const registry = new ProviderRegistry(modelConfigSchema.parse({ provider: "claude-carbon", effort: "xhigh" }), {
    env: { NO_PROXY: "above.example,localhost", no_proxy: "below.example,127.0.0.1", HERDR_BOT_TEST_ENV: "merged" },
    detectExecutable(command, fallback) {
      if (command !== "claude-carbon") return;
      fallbacks.push(fallback);
      return binary;
    },
  });
  expect(registry.catalog().providers.find(({ id }) => id === "claude-carbon")).toEqual({
    id: "claude-carbon", label: "Claude Carbon", installed: true, models: ["sonnet", "opus", "haiku"],
    supported_efforts: ["low", "medium", "high", "max"], launch_source: "path", display_target: binary,
  });
  const { adapter, effort, effectiveEffort } = registry.forTurn({});
  expect(adapter?.id).toBe("claude-carbon");
  expect(effectiveEffort.requested).toBe("xhigh");
  expect(effectiveEffort.applied).toBe("high");
  expect(effectiveEffort.supported).toBe(true);
  expect(await collect(adapter!, { ...request, effort })).toEqual([
    { kind: "meta", provider: "claude-carbon", model: "carbon-actual" },
    { kind: "delta", text: "Carbon ready" },
  ]);
  const { argv } = invocation();
  const effortAt = argv.indexOf("--effort");
  expect(argv.slice(effortAt, effortAt + 2)).toEqual(["--effort", "high"]);
  const fallback = join(homedir(), ".local", "share", "claude-carbon", "outputs", "claude-carbon");
  expect(fallbacks).toEqual([fallback, fallback]);
  const exclusions = "above.example,localhost,below.example,127.0.0.1,::1";
  expect(JSON.parse(readFileSync(join(root, "carbon-env.json"), "utf8"))).toEqual({
    NO_PROXY: exclusions, no_proxy: exclusions, LITELLM_LOCAL_MODEL_COST_MAP: "True", HERDR_BOT_TEST_ENV: "merged",
  });
});

it("uses the Claude result as a fallback despite a nonzero exit after the terminal frame", async () => {
  const binary = mockCli('emit({ type: "result", result: "只输出终态" }); process.exitCode = 9;');
  expect(await collect(new ClaudeStreamJsonModelProvider({ binary, strictMcp: false })))
    .toEqual([{ kind: "delta", text: "只输出终态" }]);
  expect(invocation().argv).not.toContain("--strict-mcp-config");
});

for (const { name, fixture, error } of [
  {
    name: "structured error even with exit code zero",
    fixture: 'emit({ type: "result", is_error: true, errors: ["API rejected the turn"] });',
    error: "API rejected the turn",
  },
  {
    name: "nonzero exit after partial output with bounded redacted stderr",
    fixture: [
      'process.stderr.write("discarded-marker " + "a".repeat(160_000) + "\\n");',
      'process.stderr.write("last diagnostic password=test-password fixture-secret\\n");',
      'emit({ type: "assistant", message: { content: [{ type: "text", text: "partial" }] } });',
      'process.exitCode = 9;',
    ].join("\n"),
    error: "exited with code 9",
  },
  { name: "empty stdout", fixture: "", error: "returned no reply text" },
  { name: "successful result without a reply", fixture: 'emit({ type: "result", is_error: false, result: "" });', error: "returned no reply text" },
  { name: "spawn failure", fixture: null, error: "spawn failed" },
]) {
  it("finishes a Claude turn as failed on " + name, async () => {
    const binary = fixture === null ? join(root, "missing-model") : mockCli(fixture);
    const { queued, events } = startTurn(new ClaudeStreamJsonModelProvider({ binary, secrets: ["fixture-secret"] }));
    const finished = await queued.done;
    expect(finished.status).toBe("failed");
    expect(finished.reply_md).toBeNull();
    const done = events().at(-1);
    expect(done?.kind).toBe("turn_done");
    expect(done?.payload.status).toBe("failed");
    expect(done?.payload.provider).toBe("claude");
    expect(done?.payload.model).toBe("chosen-model");
    expect(Number(done?.payload.duration_ms)).toBeGreaterThanOrEqual(0);
    expect(done?.payload.error).toContain(error);
    if (name.includes("nonzero")) {
      const message = String(done?.payload.error);
      expect(message).toContain("last diagnostic password=[REDACTED] [REDACTED]");
      expect(message).not.toContain("discarded-marker");
      expect(message).not.toContain("test-password");
      expect(message).not.toContain("fixture-secret");
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(4_200);
    }
  });
}

it("feeds Codex an ephemeral read-only exec prompt and stitches reasoning and replies separately", async () => {
  const binary = mockCli(String.raw`
    emit({ type: "thread.started", model: "runtime-codex" });
    emit({ type: "item.updated", item: { id: "r", type: "reasoning", text: "检查" } });
    emit({ type: "item.updated", item: { id: "r", type: "reasoning", delta: "日志" } });
    emit({ type: "item.completed", item: { id: "r", type: "reasoning", summary: ["核对", { text: "完成" }], content: [{ text: "检查日志文件" }] } });
    emit({ type: "item.updated", item: { id: "a", type: "agent_message", text: "日" } });
    emit({ type: "item.updated", item: { id: "a", type: "agent_message", delta: "志" } });
    emit({ type: "item.completed", item: { id: "a", type: "agent_message", text: "日志完成" } });
    emit({ type: "turn.completed" });
    process.exitCode = 9;
  `);
  expect(await collect(new CodexExecJsonModelProvider({ binary }), { ...request, effort: "max" })).toEqual([
    { kind: "meta", provider: "codex", model: "runtime-codex" },
    { kind: "thinking_delta", source: "content", text: "检查" }, { kind: "thinking_delta", source: "content", text: "日志" },
    { kind: "thinking_delta", source: "summary", text: "核对" }, { kind: "thinking_delta", source: "summary", text: "\n\n完成" },
    { kind: "thinking_delta", source: "content", text: "文件" },
    { kind: "delta", text: "日" }, { kind: "delta", text: "志" }, { kind: "delta", text: "完成" },
  ]);
  const { argv, input } = invocation();
  expect({ argv, input }).toEqual({
    argv: ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", "chosen-model",
      "-c", 'model_reasoning_effort="xhigh"', "-"],
    input: "Fixed instructions\n\nContext\n\n### Conversation History\nUser: Earlier prompt\nAssistant: Earlier reply\n\n### Current Message\n当前问题",
  });
});

it("surfaces structured Codex turn failures", async () => {
  const binary = mockCli('emit({ type: "turn.failed", error: { message: "Model unavailable" } });');
  await expect(collect(new CodexExecJsonModelProvider({ binary }))).rejects.toThrow("codex: Model unavailable");
});

it("reports Codex tool starts and outcomes with bounded redacted summaries", async () => {
  const binary = mockCli(String.raw`
    const command = { id: "cmd", type: "command_execution", command: "echo fixture-secret " + "x".repeat(200) };
    emit({ type: "item.started", item: command });
    emit({ type: "item.completed", item: { ...command, exit_code: 1 } });
    emit({ type: "item.started", item: { id: "mcp", type: "mcp_tool_call", tool: "memory_search" } });
    emit({ type: "item.completed", item: { id: "mcp", type: "mcp_tool_call", tool: "memory_search", status: "failed" } });
    emit({ type: "item.completed", item: { id: "file", type: "file_change", changes: [{ path: "guide.md" }] } });
    emit({ type: "item.completed", item: { id: "reply", type: "agent_message", text: "done" } });
    emit({ type: "turn.completed" });
  `);
  const summary = ("echo [REDACTED] " + "x".repeat(200)).slice(0, 120);
  expect(await collect(new CodexExecJsonModelProvider({ binary, secrets: ["fixture-secret"] }))).toEqual([
    { kind: "tool_event", payload: { id: "cmd", tool: "command_execution", tool_kind: "command_execution", summary, state: "running" } },
    { kind: "tool_event", payload: { id: "cmd", tool: "command_execution", tool_kind: "command_execution", summary, state: "error" } },
    { kind: "tool_event", payload: { id: "mcp", tool: "memory_search", state: "running" } },
    { kind: "tool_event", payload: { id: "mcp", tool: "memory_search", state: "error" } },
    { kind: "tool_event", payload: { id: "file", tool: "file_change", summary: "guide.md", state: "done" } },
    { kind: "delta", text: "done" },
  ]);
});

it("passes Agy the complete -p prompt and parses its native NDJSON frames", async () => {
  const binary = mockCli(String.raw`
    emit({ event: "init", init: { model: "agy-actual" } });
    emit({ event: "step_update", step_update: { step_type: "thinking", thinking_delta: "查看" } });
    emit({ event: "step_update", step_update: { step_type: "thinking", text_delta: "上下文" } });
    emit({ event: "step_update", step_update: { step_type: "thought", text_delta: "和历史" } });
    emit({ event: "step_update", step_update: { step_type: "tool_call", text_delta: "ignored" } });
    emit({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "可" } });
    emit({ event: "step_update", step_update: { text_delta: "以" } });
    emit({ event: "result", result: { status: "SUCCESS", response: "可以" } });
  `);
  expect(await collect(new AgyStreamJsonModelProvider({ binary }), { ...request, effort: "xhigh" })).toEqual([
    { kind: "meta", provider: "agy", model: "agy-actual" },
    { kind: "thinking_delta", text: "查看" }, { kind: "thinking_delta", text: "上下文" }, { kind: "thinking_delta", text: "和历史" },
    { kind: "delta", text: "可" }, { kind: "delta", text: "以" },
  ]);
  const { argv, input } = invocation();
  expect(argv).toEqual([
    "--output-format", "stream-json", "--disable-slash-commands", "--model", "chosen-model", "--effort", "xhigh",
    "-p=Fixed instructions\n\nContext\n\n### Conversation History\nUser: Earlier prompt\nAssistant: Earlier reply\n\n### Current Message\n当前问题",
  ]);
  expect(input).toBe("");
});

it("reports named Antigravity tool calls and results", async () => {
  const binary = mockCli(String.raw`
    const step = (step_update) => emit({ event: "step_update", step_update });
    step({ step_type: "tool_call", tool_name: "read_file", tool_call_id: "read" });
    step({ step_type: "tool_result", name: "read_file", tool_call_id: "read" });
    step({ step_type: "tool_result", tool: "grep_files", is_error: true });
    step({ step_type: "tool_call", tool_name: "run_command", tool_call_id: "shell" });
    step({ step_type: "tool_result", tool_call_id: "shell" });
    emit({ event: "result", result: { status: "SUCCESS", response: "done" } });
  `);
  expect(await collect(new AgyStreamJsonModelProvider({ binary }))).toEqual([
    { kind: "tool_event", payload: { id: "read", tool: "read_file", state: "running" } },
    { kind: "tool_event", payload: { id: "read", tool: "read_file", state: "done" } },
    { kind: "tool_event", payload: { tool: "grep_files", state: "error" } },
    { kind: "tool_event", payload: { id: "shell", tool: "run_command", tool_kind: "command_execution", state: "running" } },
    { kind: "tool_event", payload: { id: "shell", tool: "run_command", tool_kind: "command_execution", state: "done" } },
    { kind: "delta", text: "done" },
  ]);
});

it("publishes actual provider metadata and records first-reply timing once across tool rounds", async () => {
  const { queued, events } = startTurn({
    id: "auto",
    async *stream() {
      yield { kind: "meta", provider: "gateway", model: request.model! };
      yield { kind: "thinking_delta", text: "先检查" };
      yield { kind: "tool_event", payload: { id: "one", tool: "read_file", state: "running" } };
      yield { kind: "tool_event", payload: { id: "one", tool: "read_file", state: "done" } };
      yield { kind: "thinking_delta", text: "已检查" };
      yield { kind: "delta", text: "分两" };
      yield { kind: "tool_event", payload: { id: "two", tool: "grep_files", state: "running" } };
      yield { kind: "tool_event", payload: { id: "two", tool: "grep_files", state: "error", detail: "empty" } };
      yield { kind: "delta", text: "步完成" };
    },
  });
  const result = await queued.done;
  expect(result.status).toBe("succeeded");
  expect(result.reply_md).toBe("分两步完成");
  const transcript = events();
  const phases = transcript.filter(({ kind }) => kind === "turn_status").map(({ payload }) => payload);
  expect(phases.map(({ phase, provider }) => [phase, provider])).toEqual([
    ["recalling", "auto"], ["starting", "auto"], ["starting", "gateway"],
    ["thinking", "gateway"], ["tool", "gateway"], ["thinking", "gateway"], ["streaming", "gateway"],
    ["tool", "gateway"], ["thinking", "gateway"], ["streaming", "gateway"],
  ]);
  const firstTool = transcript.findIndex(({ kind }) => kind === "tool_event");
  expect(transcript.slice(firstTool - 2, firstTool).map(({ kind }) => kind)).toEqual(["thinking_delta", "turn_status"]);
  const timings = phases.flatMap(({ thinking_ms }) => typeof thinking_ms === "number" ? [thinking_ms] : []);
  expect(timings).toHaveLength(1);
  expect(transcript.at(-1)?.payload.provider).toBe("gateway");
  expect(transcript.at(-1)?.payload.thinking_ms).toBe(timings[0]);
});

it("lists Antigravity models and supported effort levels", () => {
  const registry = new ProviderRegistry(modelConfigSchema.parse({ provider: "agy" }), { detectExecutable: () => undefined });
  const catalog = registry.catalog();
  expect(catalog.active).toEqual({ provider: "agy", model: "", effort: "" });
  const agy = catalog.providers.find(({ id }) => id === "agy");
  expect(agy?.models).toEqual(["gemini-4-neon-high", "claude-sonnet-5-5-medium", "claude-opus-5-5-high"]);
  expect(agy?.supported_efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

it("runs the Herdr launcher with its argument prefix and records the requested Claude effort", async () => {
  const binary = mockCli([
    'process.stdout.write("wrapper starting\\n{invalid diagnostic}\\n");',
    'emit({ type: "result", result: "ready" });',
  ].join("\n"));
  const prefix = ["--profile", "fixture profile"];
  const external = { name: "External Agent", run: ["/usr/bin/example"] };
  writeFileSync(join(root, "programs.json"), JSON.stringify({
    programs: { claude: { name: "Wrapped Claude", run: [binary, ...prefix] }, external },
  }));
  const env = { HOME: root, PATH: root, HERDR_APP_HOME: root };
  const registry = new ProviderRegistry(modelConfigSchema.parse({ effort: "xhigh" }), { env, allowShellLauncher: false });
  const catalog = registry.catalog();
  expect(catalog.active).toEqual({ provider: "auto", model: "", effort: "xhigh" });
  expect(catalog.effective_effort.applied).toBe("high");
  const claude = catalog.providers.find(({ id }) => id === "claude");
  expect(claude?.label).toBe("Wrapped Claude");
  expect(claude?.installed).toBe(true);
  expect(claude?.launch_source).toBe("herdr-program");
  expect(claude?.display_target).toContain(prefix.join(" "));
  expect(catalog.herdr_unintegrated).toEqual([{ ...external, key: "external", installed: true, source: "herdr-program" }]);
  const injected = new ProviderRegistry(undefined, { env, detectExecutable: () => undefined }).catalog();
  expect(injected.providers.find(({ id }) => id === "claude")?.installed).toBe(false);
  expect(injected.herdr_unintegrated).toEqual([]);

  const store = new InMemoryChatStore();
  const brain = new BrainEngine({ store, hub: new InboundHub(), providerRegistry: registry });
  const turn = await brain.runTurn({ chat_id: "herdr", client_msg_id: "message", text: "Hello" });
  expect(turn.status).toBe("succeeded");
  expect(turn.reply_md).toBe("ready");
  const { argv } = invocation();
  expect(argv.slice(0, prefix.length + 1)).toEqual([...prefix, "-p"]);
  const effortAt = argv.indexOf("--effort");
  expect(argv.slice(effortAt, effortAt + 2)).toEqual(["--effort", "high"]);
  const events = store.listEventsAfter("herdr", 0);
  expect(events.find(({ kind }) => kind === "user_msg")?.payload.requested_effort).toBe("xhigh");
  const done = events.find(({ kind }) => kind === "turn_done")?.payload;
  expect(done?.provider).toBe("claude");
  expect(done?.requested_effort).toBe("xhigh");
});

it("lists Gemini launch details and starts a fresh process per turn in persistent mode", async () => {
  const binary = mockCli([
    'emit({ type: "init", model: "gemini-runtime" });',
    'emit({ type: "message", role: "assistant", delta: true, content: "Gemini reply" });',
    'emit({ type: "result", status: "success" });',
  ].join("\n"));
  const env = {
    HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"),
    HOME: root, PATH: root, HERDR_APP_HOME: root,
  };
  const { botDir } = loadConfig(env);
  writeFileSync(join(botDir, "bot.toml"), [
    "allow_shell_launcher = false", "[model]", 'provider = "gemini"', 'model = "fixture-gemini"', 'effort = "high"',
    "[agents.gemini]", "argv = " + JSON.stringify([binary, "--fixture"]), 'models = ["fixture-gemini"]',
  ].join("\n"));
  const registry = createProviderRegistry(loadConfig(env), { env, persistent: true });
  try {
    const catalog = registry.catalog();
    const gemini = catalog.providers.find(({ id }) => id === "gemini");
    expect(gemini?.label).toBe("Gemini CLI");
    expect(gemini?.installed).toBe(true);
    expect(gemini?.models).toEqual(["fixture-gemini"]);
    expect(gemini?.supported_efforts).toEqual([]);
    expect(gemini?.launch_source).toBe("bot-config");
    expect(catalog.effective_effort.requested).toBe("high");
    expect(catalog.effective_effort.applied).toBe("");
    expect(catalog.effective_effort.supported).toBe(false);
    registry.warm({ chatId: request.chatId, frozenPrefix: request.frozenPrefix, prefixHash: request.prefixHash });
    const { adapter, model, effort, effectiveEffort } = registry.forTurn({});
    expect(effectiveEffort).toEqual(catalog.effective_effort);
    const input = { ...request, model, effort };
    const chunks = await collect(adapter!, input);
    expect(chunks).toEqual([
      { kind: "meta", provider: "gemini", model: "gemini-runtime" },
      { kind: "delta", text: "Gemini reply" },
    ]);
    const first = invocation();
    expect(first.argv).toEqual(["--fixture", "-p", "", "-o", "stream-json", "--approval-mode", "plan", "--skip-trust", "-m", "fixture-gemini"]);
    expect(first.input).toContain(request.userText);
    expect(await collect(adapter!, { ...input, turnId: "second" })).toEqual(chunks);
    expect(invocation().pid).not.toBe(first.pid);
  } finally {
    registry.closeAll();
  }
});

it("accepts zero and rejects negative turn timeouts", () => {
  expect(modelConfigSchema.parse({}).timeout_ms).toBe(180_000);
  expect(modelConfigSchema.parse({ timeout_ms: 0 }).timeout_ms).toBe(0);
  expect(modelConfigSchema.safeParse({ timeout_ms: -1 }).success).toBe(false);
});

it("leaves CLI turns unbounded for both explicit providers and auto", async () => {
  const binary = mockCli('emit({ type: "result", result: "ready" });');
  const registry = new ProviderRegistry(modelConfigSchema.parse({ timeout_ms: 180_000 }), {
    env: {}, detectExecutable: () => binary,
  });
  for (const provider of ["claude", "claude-carbon", "codex", "agy", "gemini"] as const) {
    const turn = registry.forTurn({ provider });
    expect(turn.adapter?.id).toBe(provider);
    expect(turn.timeoutMs).toBeNull();
  }

  const auto = registry.forTurn({ provider: "auto" });
  expect(auto.timeoutMs).toBeNull();
  expect((await collect(auto.adapter!))[0]).toMatchObject({ kind: "meta", provider: "claude" });
});

it("applies a positive timeout to non-CLI engines and disables it at zero", () => {
  const env = { HERDR_BOT_GATEWAY_URL: "http://127.0.0.1:42420" };
  const gateway = resolveGatewayConfig(undefined, env);
  expect(gateway).not.toBeNull();
  const modelProvider: ModelProvider = { id: "custom-test", async *stream() { yield { kind: "delta", text: "ready" }; } };
  const binary = mockCli('emit({ type: "result", result: "ready" });');
  for (const timeout_ms of [180_000, 0]) {
    const config = modelConfigSchema.parse({ timeout_ms });
    const expected = timeout_ms || null;
    const registry = new ProviderRegistry(config, { gateway, env, detectExecutable: () => binary });
    expect(registry.forTurn({ provider: "auto" }).timeoutMs).toBe(expected);
    expect(registry.forTurn({ provider: "gateway" }).timeoutMs).toBe(expected);
    expect(registry.forTurn({ provider: "deterministic" }).timeoutMs).toBe(expected);
    const injected = new ProviderRegistry(config, { modelProvider, env });
    expect(injected.forTurn({})).toMatchObject({ adapter: modelProvider, timeoutMs: expected });
  }
});

it("reloads turn timeouts with a model override and keeps the last valid timeout through invalid edits", () => {
  const env = {
    HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"),
    HOME: root, PATH: root, HERDR_BOT_MODEL: "deterministic",
  };
  const config = loadConfig(env);
  const registry = createProviderRegistry(config, { env });
  const toml = join(config.botDir, "bot.toml");
  expect(registry.forTurn({})).toMatchObject({ provider: "deterministic", timeoutMs: 180_000 });
  writeFileSync(toml, '[model]\nprovider = "gateway"\ntimeout_ms = 75\n');
  expect(registry.forTurn({})).toMatchObject({ provider: "deterministic", timeoutMs: 75 });
  writeFileSync(toml, '[model]\ntimeout_ms = "');
  expect(registry.forTurn({}).timeoutMs).toBe(75);
  writeFileSync(toml, '[model]\ntimeout_ms = -1\n');
  expect(registry.forTurn({}).timeoutMs).toBe(75);
  writeFileSync(toml, '[model]\ntimeout_ms = 0\n');
  expect(registry.forTurn({}).timeoutMs).toBeNull();
});

it("merges selection patches and remembers models when switching providers", () => {
  const config = modelConfigSchema.parse({ provider: "claude", model: "sonnet", effort: "low", by_agent: { codex: "o3" } });
  const registry = new ProviderRegistry(config, { detectExecutable: () => undefined });
  expect(registry.select({ patch: { effort: "xhigh" } })).toEqual({ provider: "claude", model: "sonnet", effort: "xhigh" });
  expect(registry.select({ provider: "codex" })).toEqual({ provider: "codex", model: "o3", effort: "xhigh" });
  registry.select({ model: "gpt-test" });
  expect(registry.select({ patch: { provider: "claude" } })).toEqual({ provider: "claude", model: "sonnet", effort: "xhigh" });
  expect(registry.select({ provider: "codex" })).toEqual({ provider: "codex", model: "gpt-test", effort: "xhigh" });
  const { provider, model, effort } = registry.forTurn({ effort: "", model: "" });
  expect({ provider, model, effort }).toEqual({ provider: "codex", model: "", effort: "" });
  expect(registry.catalog().active).toEqual({ provider: "codex", model: "gpt-test", effort: "xhigh" });
});

it("reloads valid on-disk model selections and keeps the last selection through invalid edits", () => {
  const env = { HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"), HOME: root, PATH: root };
  const config = loadConfig(env);
  const registry = createProviderRegistry(config, { env });
  const toml = join(config.botDir, "bot.toml");
  expect(registry.catalog().active).toEqual({ provider: "auto", model: "", effort: "" });

  const saved = { provider: "codex", model: "saved", effort: "medium" } as const;
  writeModelSelection(config.botDir, saved);
  expect(registry.select(saved)).toEqual(saved);
  writeFileSync(toml, '[model]\nprovider = "unsupported"\n');
  expect(registry.catalog().active).toEqual(saved);
  writeFileSync(toml, '[model]\nprovider = "');
  expect(registry.catalog().active).toEqual(saved);
  writeFileSync(toml, '[model]\nprovider = "codex"\nmodel = "saved"\n\n[gateway]\nmodel = "another"\n');
  expect(registry.catalog().active).toEqual({ ...saved, effort: "" });
  const localChoice = { provider: "claude", model: "local", effort: "high" } as const;
  registry.select(localChoice);
  writeFileSync(toml, readFileSync(toml, "utf8").replace("another", "new-gateway-model"));
  expect(registry.catalog().active).toEqual(localChoice);

  const external = { provider: "agy", model: "external", effort: "max" } as const;
  writeModelSelection(config.botDir, external);
  const { provider, model, effort } = registry.forTurn({});
  expect({ provider, model, effort }).toEqual(external);
  expect(registry.catalog().active).toEqual(external);
});

it("ignores external model selection edits with an environment override or injected provider", () => {
  const env = { HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"), HOME: root, PATH: root };
  const config = loadConfig(env);
  const overridden = createProviderRegistry(config, { env: { ...env, HERDR_BOT_MODEL: "codex" } });
  const injected = createProviderRegistry(config, { env, modelProvider: new DeterministicStreamModelProvider() });
  writeModelSelection(config.botDir, { provider: "gateway", model: "external", effort: "high" });
  expect(overridden.catalog().active).toEqual({ provider: "codex", model: "", effort: "" });
  expect(injected.catalog().active).toEqual({ provider: "deterministic", model: "", effort: "" });
});

it("uses current Claude Carbon permissions for stateless turns queued before a config edit", async () => {
  const binary = mockCli('emit({ type: "result", result: "ready" });');
  const toml = join(root, "bot.toml");
  const selection = '[model]\nprovider = "claude-carbon"\n';
  writeFileSync(toml, selection + 'strict_mcp = false\nextra_allowed_tools = ["Bash(km --version)"]\n');
  const registry = new ProviderRegistry(modelConfigSchema.parse({ provider: "claude-carbon" }), {
    env: {}, modelConfigPath: toml, detectExecutable: (id) => id === "claude-carbon" ? binary : undefined,
  });
  const store = new InMemoryChatStore();
  const brain = new BrainEngine({ store, hub: new InboundHub(), providerRegistry: registry });
  const turn = { chat_id: "reload", text: "hello" };
  try {
    expect((await brain.runTurn({ ...turn, client_msg_id: "initial" })).status).toBe("succeeded");
    const initial = invocation();
    expect(initial.argv.slice(initial.argv.indexOf("--tools"), initial.argv.indexOf("--no-session-persistence"))).toEqual([
      "--tools", "Bash", "--allowedTools", "Bash(km --version)",
    ]);
    expect(initial.argv).not.toContain("--strict-mcp-config");

    const queued = brain.enqueueTurn({ ...turn, client_msg_id: "blocked" });
    writeFileSync(toml, selection + 'extra_allowed_tools = ["Bash(*)"]\n');
    const failed = await queued.done;
    expect(failed.status).toBe("failed");
    const done = store.listEventsAfter(turn.chat_id, 0).find((event) => event.kind === "turn_done" && event.turn_id === failed.turn_id);
    expect(done?.payload.error).toMatch(/Invalid bot\.toml.*model\.extra_allowed_tools/su);
    expect(invocation()).toEqual(initial);

    const recovered = brain.enqueueTurn({ ...turn, client_msg_id: "recovered" });
    writeFileSync(toml, selection);
    expect((await recovered.done).status).toBe("succeeded");
    const { argv } = invocation();
    expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--no-session-persistence"))).toEqual(["--tools", ""]);
    expect(argv).toContain("--strict-mcp-config");
  } finally { await brain.closeAll(); }
});

it("finishes Agy within 500ms and reaps it when a success result precedes stdout closure", async () => {
  const binary = join(root, "agy");
  const pidPath = join(root, "agy.pid");
  const frames = [
    { event: "init", init: { model: "gemini-4-neon-high" } },
    { event: "step_update", step_update: { step_type: "thinking", text_delta: "检查" } },
    { event: "result", result: { status: "SUCCESS", response: "PONG\n" } },
  ].map((frame) => shellQuote(JSON.stringify(frame)));
  writeFileSync(binary, [
    "#!/bin/sh",
    `printf '%s\n' "$$" > ${shellQuote(pidPath)}`,
    `printf '%s\n' ${frames.join(" ")}`,
    "exec sleep 5",
    "",
  ].join("\n"), { mode: 0o700 });

  const chunks: ModelStreamChunk[] = [];
  let resultAt = Number.NaN;
  for await (const chunk of new AgyStreamJsonModelProvider({ binary }).stream(request)) {
    if (chunk.kind === "delta") resultAt = performance.now();
    chunks.push(chunk);
  }
  expect(performance.now() - resultAt).toBeLessThan(500);
  expect(chunks).toEqual([
    { kind: "meta", provider: "agy", model: "gemini-4-neon-high" },
    { kind: "thinking_delta", text: "检查" },
    { kind: "delta", text: "PONG\n" },
  ]);
  const pid = Number(readFileSync(pidPath, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
}, 7_000);

it("falls back to the Agy result response when only thinking was streamed", async () => {
  const binary = mockCli(String.raw`
    emit({ event: "step_update", step_update: { thinking_delta: "准备" } });
    emit({ event: "result", result: { status: "SUCCESS", response: "完成" } });
  `);
  expect(await collect(new AgyStreamJsonModelProvider({ binary }))).toEqual([
    { kind: "thinking_delta", text: "准备" }, { kind: "delta", text: "完成" },
  ]);
});

for (const [result, error] of [
  [{ status: "ERROR", response: "discard me" }, "reported a failed result"],
  [{ status: "SUCCESS", error: "model is unavailable" }, "model is unavailable"],
] as const) {
  it("fails the Agy turn and flushes pending thinking on " + error, async () => {
    const binary = mockCli([
      'emit({ event: "step_update", step_update: { step_type: "thinking", text_delta: "开始" } });',
      'emit(' + JSON.stringify({ event: "result", result }) + ');',
    ].join("\n"));
    const { queued, events } = startTurn(new AgyStreamJsonModelProvider({ binary }));
    expect((await queued.done).status).toBe("failed");
    const transcript = events();
    expect(transcript.map(({ kind }) => kind)).toEqual([
      "user_msg", "turn_status", "turn_status", "turn_status", "thinking_delta", "turn_done",
    ]);
    expect(transcript.at(-2)?.payload).toEqual({ text: "开始", index: 0 });
    const done = transcript.at(-1)?.payload;
    expect(done?.status).toBe("failed");
    expect(done?.error).toBe("agy: " + error);
    expect(done?.thinking_md).toBe("开始");
    expect(done?.recalled_count).toBe(0);
    expect(done?.thinking_ms).toBeUndefined();
  });
}

it("flushes buffered thinking before an interrupted turn and drops late model chunks", async () => {
  const thinkingBuffered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { brain, queued, events } = startTurn({
    id: "test-model",
    async *stream() {
      yield { kind: "thinking_delta", text: "等待" };
      thinkingBuffered.resolve();
      await resume.promise;
      yield { kind: "delta", text: "too late" };
    },
  });
  try {
    await thinkingBuffered.promise;
    expect(brain.cancelTurn("test", queued.turn.turn_id)).toBe(queued.turn.turn_id);
    expect((await queued.done).status).toBe("interrupted");
    resume.resolve();
    await Bun.sleep(0);
    const tail = events().slice(-2);
    expect(tail.map(({ kind }) => kind)).toEqual(["thinking_delta", "turn_done"]);
    expect(tail[0]?.payload).toEqual({ text: "等待", index: 0 });
    const done = tail[1]?.payload;
    expect(done?.status).toBe("interrupted");
    expect(done?.thinking_md).toBe("等待");
    expect(done?.recalled_count).toBe(0);
    expect(done?.thinking_ms).toBeUndefined();
  } finally {
    resume.resolve();
    brain.cancelTurn("test", queued.turn.turn_id);
    await queued.done;
  }
});

it("kills an active CLI process when its turn is cancelled", async () => {
  const binary = mockCli(String.raw`
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "started" } } });
    await Bun.sleep(3000);
  `);
  const { brain, queued, events } = startTurn(new ClaudeStreamJsonModelProvider({ binary }));
  try {
    const deadline = Date.now() + 1_500;
    while (!events().some(({ kind }) => kind === "delta") && Date.now() < deadline) await Bun.sleep(10);
    expect(events().some(({ kind }) => kind === "delta")).toBe(true);
    expect(brain.cancelTurn("test", queued.turn.turn_id)).toBe(queued.turn.turn_id);
    expect((await queued.done).status).toBe("interrupted");
    const { pid } = invocation();
    const killDeadline = Date.now() + 800;
    while (Date.now() < killDeadline) {
      try { process.kill(pid, 0); } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        return;
      }
      await Bun.sleep(10);
    }
    throw new Error("Cancelled CLI is still running");
  } finally {
    brain.cancelTurn("test", queued.turn.turn_id);
    await queued.done;
  }
});

it("stops the native process behind a CLI wrapper and allows the next turn to run", async () => {
  const pidPath = join(root, "wrapped.pid");
  const binary = mockCli(String.raw`
    if (input.endsWith("next turn")) {
      emit({ type: "item.completed", item: { id: "next", type: "agent_message", text: "answered" } });
    } else {
      const native = [
        'const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });',
        'process.stdout.write(String(server.port));',
        'await Bun.sleep(12000); server.stop(true);',
      ].join("\n");
      const child = Bun.spawn([process.execPath, "-e", native], { stdout: "pipe", stderr: "inherit" });
      writeFileSync(new URL("./wrapped.pid", import.meta.url), String(child.pid));
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      emit({ type: "item.updated", item: { id: "active", type: "agent_message", text: new TextDecoder().decode(value) } });
      await child.exited;
    }
  `);
  const { brain, queued, events } = startTurn(new CodexExecJsonModelProvider({ binary }));
  let socket: ReturnType<typeof createConnection> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = Date.now() + 2_000;
    while (!events().some(({ kind }) => kind === "delta") && Date.now() < deadline) await Bun.sleep(10);
    const port = Number(events().find(({ kind }) => kind === "delta")?.payload.text);
    expect(port).toBeGreaterThan(0);
    socket = createConnection({ port, host: "127.0.0.1" });
    const connected = Promise.withResolvers<void>();
    const socketClosed = Promise.withResolvers<boolean>();
    socket.once("connect", () => connected.resolve());
    socket.once("error", (error) => connected.reject(error));
    socket.once("close", () => socketClosed.resolve(true));
    await connected.promise;

    const next = brain.enqueueTurn({ chat_id: "test", client_msg_id: "next", text: "next turn" });
    expect(brain.cancelTurn("test", queued.turn.turn_id)).toBe(queued.turn.turn_id);
    expect((await queued.done).status).toBe("interrupted");
    timer = setTimeout(() => socketClosed.resolve(false), 800);
    const closed = await socketClosed.promise;
    const finished = await next.done;
    expect(finished.status).toBe("succeeded");
    expect(finished.reply_md).toBe("answered");
    expect(closed).toBe(true);
  } finally {
    clearTimeout(timer);
    socket?.destroy();
    brain.cancelTurn("test", queued.turn.turn_id);
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8"));
      try { process.kill(pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await queued.done;
  }
});
