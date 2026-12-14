import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderRegistry, GatewayStreamModelProvider, ProviderRegistry } from "../../src/chat/brain.ts";
import type { ModelProvider, ModelStreamChunk, ModelStreamRequest } from "../../src/chat/contracts.ts";
import { createToolAuthorizer, type BotContext } from "../../src/core/bot-context.ts";
import type { BotDescriptor } from "../../src/core/bot-registry.ts";
import {
  collectRuntimeSecrets, extractProxySecrets, gatewayConfigSchema, loadConfig, modelConfigSchema, resolveGatewayConfig, type ResolvedGatewayConfig,
} from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { MemoryMcpService } from "../../src/memory/mcp-server.ts";
import { ControlPlane } from "../../src/worker/control-plane.ts";

const request: ModelStreamRequest = {
  chatId: "chat-gateway", turnId: "turn", frozenPrefix: "Fixed instructions", prefixHash: "hash",
  frozenMemoryEpoch: 1, dynamicContext: "Current context", contextRefs: [], recalledMemories: [],
  history: [{ role: "user", content: "Earlier prompt" }, { role: "assistant", content: "Earlier reply" }], userText: "当前问题",
};

const anthropic: ResolvedGatewayConfig = {
  format: "anthropic", baseUrl: "https://gateway.example/prefix/v1/", apiKey: "fixture-gateway-key", authHeader: "x-api-key",
  model: "configured-model", models: ["configured-model"], maxToolSteps: 8,
};
const openai: ResolvedGatewayConfig = {
  ...anthropic, format: "openai", baseUrl: "https://gateway.example/prefix", authHeader: "bearer",
};

interface GatewayRequestBody {
  readonly model: string;
  readonly stream: boolean;
  readonly max_tokens?: number;
  readonly system?: string;
  readonly messages: readonly { readonly role: string; readonly content: unknown; readonly tool_call_id?: string }[];
  readonly tools?: readonly { readonly name?: string; readonly function?: { readonly name: string } }[];
}

function mockFetch(...responses: readonly Response[]) {
  const requests: { url: string; init?: RequestInit; body: GatewayRequestBody }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const response = responses[requests.length];
    requests.push({ url: String(url), init, body: JSON.parse(String(init?.body)) });
    if (!response) throw new Error("Unexpected gateway request");
    return response;
  };
  return { fetchImpl, requests };
}

function sse(...frames: readonly (string | { type?: string; [key: string]: unknown })[]): Response {
  const wire = frames.map((frame) => typeof frame === "string"
    ? "data: " + frame + "\r\n\r\n"
    : (frame.type ? "event: " + frame.type + "\r\n" : "") + "data: " + JSON.stringify(frame) + "\r\n\r\n").join("");
  const bytes = new TextEncoder().encode(wire);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 23) controller.enqueue(bytes.subarray(offset, offset + 23));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function anthropicMessage(...content: readonly object[]): Response {
  return Response.json({ type: "message", model: "anthropic-runtime", content });
}

function anthropicTool(id: string, name: string, input: object = {}) {
  return { type: "tool_use", id, name, input };
}

function openAiMessage(message: object): Response {
  return Response.json({ model: "openai-runtime", choices: [{ message }] });
}

function openAiDelta(delta: object, model?: string) {
  return { model, choices: [{ delta }] };
}

function openAiTool(id: string, name: string, args: object = {}) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

async function collect(provider: ModelProvider, input = request, signal?: AbortSignal): Promise<ModelStreamChunk[]> {
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of provider.stream(input, signal)) chunks.push(chunk);
  return chunks;
}

async function withFixture(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "herdr-gateway-"));
  try { await run(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function fixtureConfig(root: string) {
  return loadConfig({ HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state") });
}

test("streams Anthropic thinking and text, replays tool results, and accepts a JSON response", async () => {
  await withFixture(async (root) => {
    writeFileSync(join(root, "note.txt"), "fixture note\n");
    const { fetchImpl, requests } = mockFetch(sse(
      { type: "message_start", message: { model: "anthropic-runtime" } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "检查文件" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "fixture-signature" } },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "已读取：" } },
      { type: "content_block_start", index: 2, content_block: anthropicTool("read", "read_file") },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"note.txt"}' } },
      { type: "message_stop" },
    ), anthropicMessage({ type: "text", text: "完成" }));
    const signal = new AbortController().signal;
    const chunks = await collect(new GatewayStreamModelProvider({ config: anthropic, fetchImpl, toolContext: { cwd: root } }),
      { ...request, model: "requested-model" }, signal);
    expect(chunks).toEqual([
      { kind: "meta", provider: "gateway", model: "anthropic-runtime" },
      { kind: "thinking_delta", text: "检查文件" },
      { kind: "delta", text: "已读取：" },
      { kind: "tool_event", payload: { id: "read", tool: "read_file", summary: '{"path":"note.txt"}', state: "running" } },
      { kind: "tool_event", payload: { id: "read", tool: "read_file", summary: '{"path":"note.txt"}', state: "done" } },
      { kind: "meta", provider: "gateway", model: "anthropic-runtime" },
      { kind: "delta", text: "完成" },
    ]);
    expect(requests).toHaveLength(2);
    const [first, second] = requests;
    expect(first!.url).toBe("https://gateway.example/prefix/v1/messages");
    expect(first!.init?.method).toBe("POST");
    expect(first!.init?.redirect).toBe("error");
    expect(first!.init?.signal).toBe(signal);
    expect(first!.init?.headers).toEqual({
      "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": anthropic.apiKey,
    });
    const { tools, ...body } = first!.body;
    expect(body).toEqual({
      model: "requested-model", stream: true, max_tokens: 4096, system: request.frozenPrefix,
      messages: [...request.history, { role: "user", content: "Current context\n\n当前问题" }],
    });
    expect(tools?.map(({ name }) => name)).toEqual(["list_projects", "read_file", "list_dir", "grep_files"]);
    expect(second!.body.messages.slice(-2)).toEqual([
      { role: "assistant", content: [
        { type: "thinking", thinking: "检查文件", signature: "fixture-signature" },
        { type: "text", text: "已读取：" },
        anthropicTool("read", "read_file", { path: "note.txt" }),
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "read", content: "fixture note\n" }] },
    ]);
  });
});

test("streams OpenAI reasoning and text, assembles tool calls by index, and stops at DONE", async () => {
  await withFixture(async (root) => {
    writeFileSync(join(root, "projects.md"), "Project catalog\n");
    const { fetchImpl, requests } = mockFetch(sse(
      openAiDelta({ reasoning_content: "检查项目" }, "openai-runtime"),
      openAiDelta({ tool_calls: [{ index: 1, id: "list", function: { name: "list_", arguments: '{"path":' } }] }, "ignored-model"),
      openAiDelta({ tool_calls: [{ index: 0, id: "projects", function: { name: "list_projects", arguments: "{}" } }] }),
      openAiDelta({ tool_calls: [{ index: 1, function: { name: "dir", arguments: '"."}' } }] }),
      "[DONE]",
      openAiDelta({ content: "ignored" }),
    ), sse(openAiDelta({ reasoning: "找到结果" }), openAiDelta({ content: "已" }), openAiDelta({ content: "完成" }), "[DONE]"));
    const chunks = await collect(new GatewayStreamModelProvider({ config: openai, fetchImpl, toolContext: { botDir: root } }));
    expect(chunks).toEqual([
      { kind: "meta", provider: "gateway", model: "openai-runtime" },
      { kind: "thinking_delta", text: "检查项目" },
      { kind: "tool_event", payload: { id: "projects", tool: "list_projects", summary: "{}", state: "running" } },
      { kind: "tool_event", payload: { id: "projects", tool: "list_projects", summary: "{}", state: "done" } },
      { kind: "tool_event", payload: { id: "list", tool: "list_dir", summary: '{"path":"."}', state: "running" } },
      { kind: "tool_event", payload: { id: "list", tool: "list_dir", summary: '{"path":"."}', state: "done" } },
      { kind: "thinking_delta", text: "找到结果" },
      { kind: "delta", text: "已" }, { kind: "delta", text: "完成" },
    ]);
    expect(requests).toHaveLength(2);
    const [first, second] = requests;
    expect(first!.url).toBe("https://gateway.example/prefix/v1/chat/completions");
    expect(first!.init?.headers).toEqual({ "content-type": "application/json", authorization: "Bearer " + openai.apiKey });
    expect(first!.body.model).toBe("configured-model");
    expect(first!.body.messages).toEqual([
      { role: "system", content: request.frozenPrefix }, ...request.history,
      { role: "user", content: "Current context\n\n当前问题" },
    ]);
    expect(first!.body.tools?.map((tool) => tool.function?.name)).toEqual(["list_projects", "read_file", "list_dir", "grep_files"]);
    expect(second!.body.messages.slice(-3)).toEqual([
      { role: "assistant", content: null, tool_calls: [openAiTool("projects", "list_projects"), openAiTool("list", "list_dir", { path: "." })] },
      { role: "tool", tool_call_id: "projects", content: "Project catalog\n" },
      { role: "tool", tool_call_id: "list", content: "file\tprojects.md" },
    ]);
  });
});

for (const { name, config, effort, expected } of [
  { name: "OpenAI downgrade", config: openai, effort: "max", expected: { reasoning_effort: "high" } },
  { name: "OpenAI default", config: openai, effort: "", expected: {} },
  { name: "OpenAI off", config: { ...openai, effortMode: "off" }, effort: "high", expected: {} },
  { name: "Anthropic auto", config: anthropic, effort: "xhigh", expected: { max_tokens: 4096, output_config: { effort: "high" } } },
  { name: "Anthropic output_config", config: { ...anthropic, effortMode: "output_config" }, effort: "medium",
    expected: { max_tokens: 4096, output_config: { effort: "medium" } } },
  { name: "Anthropic thinking", config: { ...anthropic, effortMode: "anthropic_thinking" }, effort: "max",
    expected: { max_tokens: 12_288, thinking: { type: "enabled", budget_tokens: 8192 } } },
  { name: "Anthropic thinking with default effort", config: { ...anthropic, effortMode: "anthropic_thinking" }, effort: "",
    expected: { max_tokens: 4096 } },
  { name: "Anthropic off", config: { ...anthropic, effortMode: "off" }, effort: "high", expected: { max_tokens: 4096 } },
] as const) {
  test("sends the expected effort fields for " + name, async () => {
    const response = config.format === "anthropic" ? anthropicMessage({ type: "text", text: "done" }) : openAiMessage({ content: "done" });
    const { fetchImpl, requests } = mockFetch(response);
    const registry = new ProviderRegistry(modelConfigSchema.parse({ effort }), {
      gateway: config, fetchImpl, detectExecutable: () => undefined,
    });
    const turn = registry.forTurn({});
    expect(registry.catalog().effective_effort).toEqual(turn.effectiveEffort);
    if (config.effortMode === "off") {
      expect(turn.effectiveEffort.requested).toBe(effort);
      expect(turn.effectiveEffort.applied).toBe("");
      expect(turn.effectiveEffort.supported).toBe(false);
    }
    expect((await collect(turn.adapter!, { ...request, effort: turn.effort })).at(-1)).toEqual({ kind: "delta", text: "done" });
    const { model, stream, messages, system, tools, ...effortFields } = requests[0]!.body;
    expect(effortFields).toEqual(expected);
  });
}

test("streams split OpenAI think tags and replays only reply text after a tool call", async () => {
  const tool = openAiTool("projects", "list_projects");
  const { fetchImpl, requests } = mockFetch(sse(
    ...["<th", "ink>先分析", "项目</thi", "nk>先查项目\n<", "think>检查索引</th"].map((content) => openAiDelta({ content })),
    openAiDelta({ tool_calls: [tool] }), "[DONE]",
  ), openAiMessage({ content: "<think>工具已返回</think>完成" }));

  const chunks = await collect(new GatewayStreamModelProvider({ config: openai, fetchImpl }));
  expect(chunks).toEqual([
    { kind: "thinking_delta", text: "先分析" },
    { kind: "thinking_delta", text: "项目" },
    { kind: "delta", text: "先查项目\n" },
    { kind: "thinking_delta", text: "检查索引" },
    { kind: "thinking_delta", text: "</th" },
    { kind: "tool_event", payload: { id: "projects", tool: "list_projects", summary: "{}", state: "running" } },
    { kind: "tool_event", payload: { id: "projects", tool: "list_projects", summary: "{}", state: "done" } },
    { kind: "meta", provider: "gateway", model: "openai-runtime" },
    { kind: "thinking_delta", text: "工具已返回" },
    { kind: "delta", text: "完成" },
  ]);
  expect(requests[1]!.body.messages.at(-2)).toEqual({ role: "assistant", content: "先查项目\n", tool_calls: [tool] });
});

test("preserves OpenAI think tag literals inside fragmented Markdown fences and inline code", async () => {
  const literal = [
    "举例说 <think>内联文本</think>",
    "````html",
    "<think>代码块</think>",
    "```",
    "<think>短围栏未闭合</think>",
    "````",
    "  ~~~html",
    "<think>波浪线围栏</think>",
    "~~~",
    "跨行 ``",
    "<think>行内代码</think> ``",
    "",
  ].join("\r\n");
  const source = literal + "<think>单独的推理</think>答复\n<thi";
  const { fetchImpl } = mockFetch(sse(...Array.from(source, (content) => openAiDelta({ content })), "[DONE]"));
  const chunks = await collect(new GatewayStreamModelProvider({ config: openai, fetchImpl }));
  const text = (kind: "delta" | "thinking_delta") => chunks.flatMap((chunk) => chunk.kind === kind ? [chunk.text] : []).join("");
  expect(text("delta")).toBe(literal + "答复\n<thi");
  expect(text("thinking_delta")).toBe("单独的推理");
});

test("uses a single OpenAI reasoning encoding per round when a gateway sends both", async () => {
  const nativeFirst = mockFetch(sse(
    openAiDelta({ reasoning_content: "原生", reasoning: "别名", content: "<th" }),
    openAiDelta({ reasoning: "推理", content: "ink>重复" }),
    openAiDelta({ content: "</think>正文" }), "[DONE]",
  ));
  const tagFirst = mockFetch(sse(
    openAiDelta({ content: "<think>标签" }),
    openAiDelta({ reasoning_content: "重复", content: "推理</think>正文" }), "[DONE]",
  ));
  for (const [fixture, first] of [[nativeFirst, "原生"], [tagFirst, "标签"]] as const) {
    const chunks = await collect(new GatewayStreamModelProvider({ config: openai, fetchImpl: fixture.fetchImpl }));
    expect(chunks).toEqual([
      { kind: "thinking_delta", text: first }, { kind: "thinking_delta", text: "推理" }, { kind: "delta", text: "正文" },
    ]);
  }
});

test("accepts OpenAI JSON tool calls and requests the final reply without tools at the step limit", async () => {
  const { fetchImpl, requests } = mockFetch(
    openAiMessage({ content: null, tool_calls: [openAiTool("first", "list_projects")] }),
    openAiMessage({ content: "最终答复", tool_calls: [openAiTool("past-limit", "list_projects")] }),
  );
  const chunks = await collect(new GatewayStreamModelProvider({ config: { ...openai, maxToolSteps: 1 }, fetchImpl }));
  expect(requests).toHaveLength(2);
  expect(requests[0]!.body.tools).toHaveLength(4);
  expect(requests[1]!.body.tools).toBeUndefined();
  const outcomes = chunks.flatMap((chunk) => chunk.kind === "tool_event" ? [[chunk.payload.id, chunk.payload.state]] : []);
  expect(outcomes).toEqual([["first", "running"], ["first", "done"]]);
  expect(chunks.at(-1)).toEqual({ kind: "delta", text: "最终答复" });
});

test("bounds and redacts local tool results, rejects binaries, and skips ignored search paths", async () => {
  await withFixture(async (root) => {
    for (const dir of ["src", ".git", "node_modules"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, "projects.md"), "A project with fixture-secret\n");
    writeFileSync(join(root, "src", "note.txt"), "before\nneedle[1] fixture-secret\nafter\n");
    writeFileSync(join(root, "wide.txt"), "界".repeat(20_000));
    writeFileSync(join(root, "binary.txt"), Buffer.from("needle[1] binary match\0"));
    writeFileSync(join(root, "oversize.txt"), "needle[1] oversize match\n" + "x".repeat(256 * 1024));
    writeFileSync(join(root, ".git", "data.txt"), "needle[1] ignored git match");
    writeFileSync(join(root, "node_modules", "data.txt"), "needle[1] ignored package match");
    symlinkSync(join(root, "src", "note.txt"), join(root, "linked.txt"));
    const { fetchImpl, requests } = mockFetch(anthropicMessage(
      anthropicTool("projects", "list_projects"),
      anthropicTool("lines", "read_file", { path: "src/note.txt", offset_line: 2, limit_lines: 1 }),
      anthropicTool("wide", "read_file", { path: "wide.txt" }),
      anthropicTool("dir", "list_dir", { path: "." }),
      anthropicTool("grep", "grep_files", { path: ".", pattern: "needle[1]" }),
      anthropicTool("binary", "read_file", { path: "binary.txt" }),
      anthropicTool("nul", "read_file", { path: "note\0.txt" }),
      anthropicTool("non-file", "read_file", { path: "src" }),
    ), anthropicMessage({ type: "text", text: "工具调用结束" }));
    const chunks = await collect(new GatewayStreamModelProvider({
      config: anthropic, fetchImpl, toolContext: { botDir: root, secrets: ["fixture-secret"] },
    }));
    const results = requests[1]!.body.messages.at(-1)!.content as readonly {
      tool_use_id: string; content: string; is_error?: boolean;
    }[];
    const byId = new Map(results.map((entry) => [entry.tool_use_id, entry]));
    expect(byId.get("projects")?.content).toBe("A project with [REDACTED]\n");
    expect(byId.get("lines")?.content).toBe("needle[1] [REDACTED]\n");
    const wide = byId.get("wide")!.content;
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(32 * 1024);
    expect(wide).toMatch(/^界+$/u);
    expect(byId.get("dir")?.content).toContain("dir\tsrc");
    expect(byId.get("dir")?.content).toContain("file\tprojects.md");
    expect(byId.get("grep")?.content.split("\n")).toHaveLength(1);
    expect(byId.get("grep")?.content).toContain("src/note.txt:2: needle[1] [REDACTED]");
    expect(results.filter(({ is_error }) => is_error).map(({ tool_use_id }) => tool_use_id)).toEqual(["binary", "nul", "non-file"]);
    const errors = chunks.flatMap((chunk) => chunk.kind === "tool_event" && chunk.payload.state === "error" ? [chunk.payload.detail] : []);
    expect(errors).toEqual(["Cannot read a binary file", "Expected a nonempty path without NUL bytes", "Expected a regular file"]);
    expect(JSON.stringify(results)).not.toContain("fixture-secret");
  });
});

test("exposes injected memory and Board tools and supplies the current chat ID", async () => {
  await withFixture(async (root) => {
    const config = fixtureConfig(root);
    writeFileSync(join(config.memoryDir, "USER.md"), "Preference: fixture-private-value");
    const db = openDatabase(config.dbPath);
    try {
      const { fetchImpl, requests } = mockFetch(anthropicMessage(
        anthropicTool("memory", "memory_search", { query: "fixtures" }),
        anthropicTool("board", "board_upsert_item", { kind: "task", status: "done", title: "Fixture" }),
      ), anthropicMessage({ type: "text", text: "已更新" }));
      await collect(new GatewayStreamModelProvider({ config: anthropic, fetchImpl, secrets: ["fixture-private-value"], toolContext: {
        botDir: config.botDir, memoryService: new MemoryMcpService({ db, memoryDir: config.memoryDir }), controlPlane: new ControlPlane(db),
      } }));
      expect(requests[0]!.body.tools?.map(({ name }) => name)).toEqual([
        "list_projects", "read_file", "list_dir", "grep_files", "memory_search", "repo_pitfalls", "record_lesson",
        "board_upsert_item", "worker_dispatch", "worker_status", "worker_stop",
        "run_dispatch", "run_status", "run_cancel",
      ]);
      expect(db.query("SELECT chat_id, status, title FROM bot_items").get()).toEqual({ chat_id: request.chatId, status: "done", title: "Fixture" });
      const results = JSON.stringify(requests[1]!.body.messages.at(-1));
      expect(results).toContain("Preference: [REDACTED]");
      expect(results).not.toContain("fixture-private-value");
    } finally { db.close(); }
  });
});

test("cleans bounded HTTP errors and diagnoses missing models or reply text", async () => {
  let cancelled = false;
  const error = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("\x1b[31mRejected\x1b[0m " + anthropic.apiKey + " " + "x".repeat(5000) + "tail-marker"));
    },
    cancel() { cancelled = true; },
  }), { status: 429 });
  const { fetchImpl, requests } = mockFetch(error, sse("[DONE]"));
  const provider = new GatewayStreamModelProvider({ config: anthropic, fetchImpl });
  const failure = await collect(provider).then(() => "", (error: Error) => error.message);
  expect(failure).toContain("gateway: HTTP 429 · Rejected [REDACTED]");
  expect(failure).not.toContain(anthropic.apiKey);
  expect(failure).not.toContain("\x1b");
  expect(failure).not.toContain("tail-marker");
  expect(cancelled).toBe(true);
  await expect(collect(provider)).rejects.toThrow("gateway: returned no reply text");
  await expect(collect(new GatewayStreamModelProvider({ config: { ...anthropic, model: "" }, fetchImpl })))
    .rejects.toThrow(/bot\.toml \[gateway\]\.model.*\/model gateway/u);
  expect(requests).toHaveLength(2);
});

test("resolves the configured gateway first and uses the specified credential precedence", () => {
  const config = gatewayConfigSchema.parse({
    base_url: " https://configured.example/v1/// ", api_key: " direct-key ", api_key_env: "GATEWAY_FIXTURE_KEY",
    auth_header: "bearer", model: "configured", models: ["other", "", "other", "  third  "], max_tool_steps: 3,
  });
  const env = {
    GATEWAY_FIXTURE_KEY: " named-key ", HERDR_BOT_GATEWAY_URL: "https://env.example",
    HERDR_BOT_GATEWAY_API_KEY: " env-key ", HERDR_BOT_GATEWAY_FORMAT: "openai", HERDR_BOT_GATEWAY_MODEL: "env-model",
  };
  expect(resolveGatewayConfig(config, env)).toEqual({
    format: "anthropic", baseUrl: "https://configured.example/v1", apiKey: "direct-key", authHeader: "bearer",
    model: "configured", models: ["configured", "other", "third"], maxToolSteps: 3,
  });
  expect(resolveGatewayConfig({ ...config, api_key: "" }, env)?.apiKey).toBe("named-key");
  expect(resolveGatewayConfig({ ...config, api_key: "", api_key_env: "UNSET" }, env)?.apiKey).toBe("env-key");
  expect(resolveGatewayConfig(undefined, env)).toEqual({
    format: "openai", baseUrl: "https://env.example", apiKey: "env-key", authHeader: "bearer",
    model: "env-model", models: ["env-model"], maxToolSteps: 8,
  });
});

test("validates gateway protocols and omits proxy settings for keyless loopback URLs", () => {
  const env = { HTTPS_PROXY: "http://env-proxy.example:8080" };
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const url = "http://" + host + ":1234";
    expect(resolveGatewayConfig(undefined, { HERDR_BOT_GATEWAY_URL: url + "/" })?.baseUrl).toBe(url);
    const local = resolveGatewayConfig(gatewayConfigSchema.parse({ base_url: url, proxy: "http://config-proxy.example:8080" }), env);
    expect(local?.apiKey).toBe("");
    expect(Object.hasOwn(local!, "proxy")).toBe(false);
    expect(Object.hasOwn(local!, "proxySource")).toBe(false);
  }
  expect(resolveGatewayConfig(undefined, { HERDR_BOT_GATEWAY_URL: "https://localhost.example", HERDR_BOT_GATEWAY_API_KEY: " " })).toBeNull();
  expect(resolveGatewayConfig(undefined, { HERDR_BOT_GATEWAY_URL: "file:///sample", HERDR_BOT_GATEWAY_API_KEY: "key" })).toBeNull();
  expect(resolveGatewayConfig(gatewayConfigSchema.parse({ base_url: "bad URL" }), { HERDR_BOT_GATEWAY_URL: "http://localhost" })).toBeNull();
});

test("uses Anthropic credentials before OpenAI and requires the corresponding key", () => {
  const env = { OPENAI_BASE_URL: "https://openai.example/", OPENAI_API_KEY: " openai-key ", OPENAI_MODEL: " openai-model " };
  const anthropicEnv = { ...env, ANTHROPIC_BASE_URL: "https://anthropic.example/", ANTHROPIC_MODEL: " anth-model " };
  expect(resolveGatewayConfig(undefined, { ...anthropicEnv, ANTHROPIC_AUTH_TOKEN: " token ", ANTHROPIC_API_KEY: "api-key" })).toEqual({
    format: "anthropic", baseUrl: "https://anthropic.example", apiKey: "token", authHeader: "bearer",
    model: "anth-model", models: ["anth-model"], maxToolSteps: 8,
  });
  expect(resolveGatewayConfig(undefined, { ...anthropicEnv, ANTHROPIC_API_KEY: "api-key" })?.authHeader).toBe("x-api-key");
  expect(resolveGatewayConfig(undefined, { ...anthropicEnv, ANTHROPIC_BASE_URL: "http://localhost" })).toBeNull();
  expect(resolveGatewayConfig(undefined, { OPENAI_BASE_URL: "http://localhost" })).toBeNull();
  expect(resolveGatewayConfig(undefined, env)).toEqual({
    format: "openai", baseUrl: "https://openai.example", apiKey: "openai-key", authHeader: "bearer",
    model: "openai-model", models: ["openai-model"], maxToolSteps: 8,
  });
});

test("wires auto to the configured gateway and collects its credentials for runtime redaction", async () => {
  await withFixture(async (root) => {
    const seeded = fixtureConfig(root);
    expect(seeded.bot.model.provider).toBe("auto");
    writeFileSync(join(seeded.botDir, "bot.toml"), [
      '[model]', 'provider = "claude"', '[dlp]', 'secrets = ["fixture-secret", "fixture-secret"]',
      '[gateway]', 'base_url = "https://gateway.example"', 'api_key_env = "GATEWAY_FIXTURE_KEY"', 'model = "gateway-model"',
      'proxy = "http://fixture-proxy-user:fixture-proxy-pass@proxy.example:8080"',
    ].join("\n"));
    const config = fixtureConfig(root);
    const env = { HERDR_BOT_MODEL: "auto", GATEWAY_FIXTURE_KEY: " fixture-gateway-key " };
    expect(collectRuntimeSecrets(config, env)).toEqual([
      "fixture-secret", "fixture-gateway-key", "fixture-proxy-user", "fixture-proxy-pass", "fixture-proxy-user:fixture-proxy-pass",
      Buffer.from("fixture-proxy-user:fixture-proxy-pass").toString("base64"),
    ]);
    const { fetchImpl, requests } = mockFetch(anthropicMessage({ type: "text", text: "网关答复" }));
    const registry = createProviderRegistry(config, { env, fetchImpl });
    const { adapter, model } = registry.forTurn({});
    expect(registry.catalog().active).toEqual({ provider: "auto", model: "", effort: "" });
    expect(registry.catalog().providers.slice(0, 2)).toEqual([
      { id: "auto", label: "Auto (网关优先)", installed: true, models: [], supported_efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "gateway", label: "Gateway API", installed: true, models: ["gateway-model"], supported_efforts: ["low", "medium", "high"] },
    ]);
    expect(await collect(adapter!, { ...request, model })).toEqual([
      { kind: "meta", provider: "gateway", model: "gateway-model" },
      { kind: "meta", provider: "gateway", model: "anthropic-runtime" },
      { kind: "delta", text: "网关答复" },
    ]);
    expect(requests[0]!.body.model).toBe("gateway-model");
  });
});

test("falls back to the first available CLI and reports when neither a gateway nor a CLI is configured", async () => {
  await withFixture(async (root) => {
    const binary = join(root, "fixture-codex");
    writeFileSync(binary, [
      "#!/bin/sh", "/bin/cat >/dev/null",
      'printf \'%s\\n\' \'{"type":"item.completed","item":{"type":"agent_message","text":"local reply"}}\'',
    ].join("\n") + "\n", { mode: 0o700 });
    const detected: string[] = [];
    const registry = new ProviderRegistry(undefined, { detectExecutable(command) {
      detected.push(command);
      return command === "codex" ? binary : undefined;
    } });
    expect(await collect(registry.forTurn({}).adapter!)).toEqual([
      { kind: "meta", provider: "codex", model: "" }, { kind: "delta", text: "local reply" },
    ]);
    expect(detected).toEqual(["claude", "claude-carbon", "codex"]);
    const empty = new ProviderRegistry(undefined, { detectExecutable: () => undefined });
    expect(empty.catalog().providers.find(({ id }) => id === "auto")?.installed).toBe(false);
    await expect(collect(empty.forTurn({}).adapter!)).rejects.toThrow("auto: no available model provider");
    await expect(collect(empty.forTurn({ provider: "gateway" }).adapter!)).rejects.toThrow("gateway: not configured");
  });
});

test("distinguishes explicit and inherited gateway proxies and supports ANTHROPIC_DEFAULT_FABLE_MODEL_NAME", () => {
  const config = gatewayConfigSchema.parse({
    base_url: "https://aigc.example/v1/anthropic",
    api_key: "tok",
    auth_header: "bearer",
    proxy: " http://127.0.0.1:7897 ",
    model: "kimi-k3.1-pro",
  });
  const env = { HTTPS_PROXY: "http://env-proxy.example:8080" };
  const remote = resolveGatewayConfig(config, env);
  expect(remote?.proxy).toBe("http://127.0.0.1:7897");
  expect(remote?.proxySource).toBe("config");
  expect(resolveGatewayConfig({ ...config, proxy: "  " }, env)?.proxySource).toBe("env");

  const fromEnv = resolveGatewayConfig(undefined, {
    ANTHROPIC_BASE_URL: "https://aigc.example/v1/anthropic",
    ANTHROPIC_AUTH_TOKEN: "tok",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: "kimi-k3.1-pro",
  });
  expect(fromEnv).toEqual({
    format: "anthropic",
    baseUrl: "https://aigc.example/v1/anthropic",
    apiKey: "tok",
    authHeader: "bearer",
    proxy: "http://127.0.0.1:7897",
    proxySource: "env",
    model: "kimi-k3.1-pro",
    models: ["kimi-k3.1-pro"],
    maxToolSteps: 8,
  });
});

test("passes an explicitly configured proxy and the original request options to injected fetch", async () => {
  const config: ResolvedGatewayConfig = { ...anthropic, proxy: "http://127.0.0.1:7897", proxySource: "config" };
  const { fetchImpl, requests } = mockFetch(anthropicMessage({ type: "text", text: "ok" }));
  const signal = new AbortController().signal;
  const provider = new GatewayStreamModelProvider({ config, fetchImpl });
  expect(await collect(provider, request, signal)).toEqual([
    { kind: "meta", provider: "gateway", model: "anthropic-runtime" },
    { kind: "delta", text: "ok" },
  ]);
  expect(requests).toHaveLength(1);
  const sent = requests[0]!;
  expect(sent.url).toBe("https://gateway.example/prefix/v1/messages");
  expect(sent.init).toEqual({
    method: "POST", signal, redirect: "error", proxy: config.proxy,
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": config.apiKey },
    body: JSON.stringify(sent.body),
  });
});

test("reports invalid explicit proxies at request time without falling back to an environment proxy", async () => {
  for (const [proxy, message] of [
    [" socks5://fixture-user:fixture-pass@proxy.example:1080 ", "gateway: Unsupported proxy URL protocol"],
    [" malformed proxy URL ", "gateway: Invalid proxy URL"],
  ] as const) {
    const config = resolveGatewayConfig(gatewayConfigSchema.parse({
      base_url: "https://gateway.invalid", api_key: anthropic.apiKey, model: anthropic.model, proxy,
    }), { HTTPS_PROXY: "http://env-proxy.invalid:8080" });
    expect(config?.proxy).toBe(proxy.trim());
    expect(config?.proxySource).toBe("config");
    const provider = new GatewayStreamModelProvider({ config: config! });
    const failure = await collect(provider, request, AbortSignal.timeout(1_500)).then(() => "", (error: Error) => error.message);
    expect(failure).toBe(message);
  }
});

test("extracts raw, decoded, and Basic proxy credentials, including username-only URLs", () => {
  const raw = "proxy%2Buser:proxy%40pass%3Aword%24";
  const decoded = "proxy+user:proxy@pass:word$";
  expect(extractProxySecrets("https://" + raw + "@proxy.example:8080")).toEqual([
    "proxy%2Buser", "proxy+user", "proxy%40pass%3Aword%24", "proxy@pass:word$", raw, decoded,
    Buffer.from(raw).toString("base64"), Buffer.from(decoded).toString("base64"),
  ]);
  expect(extractProxySecrets("http://proxy-token@proxy.example:8080")).toEqual([
    "proxy-token", "proxy-token:", Buffer.from("proxy-token:").toString("base64"),
  ]);
  expect(extractProxySecrets("http://proxy.example:8080")).toEqual([]);
  expect(extractProxySecrets("invalid proxy URL")).toEqual([]);
  expect(extractProxySecrets(undefined)).toEqual([]);
});

test("masks proxy credentials echoed in gateway errors, including decoded URLs and Basic auth", async () => {
  const raw = "proxy%2Buser:proxy%40pass%3Aword%24";
  const decoded = "proxy+user:proxy@pass:word$";
  for (const [userinfo, decodedUserinfo, credentials] of [
    [raw, decoded, [raw, decoded, "proxy%2Buser", "proxy+user", "proxy%40pass%3Aword%24", "proxy@pass:word$",
      Buffer.from(raw).toString("base64"), Buffer.from(decoded).toString("base64")]],
    ["proxy-token", "proxy-token", ["proxy-token", Buffer.from("proxy-token:").toString("base64")]],
  ] as const) {
    const proxy = "http://" + userinfo + "@proxy.example:8080";
    const decodedUrl = "http://" + decodedUserinfo + "@proxy.example:8080";
    const detail = ["Failed to use " + proxy, "Decoded URL " + decodedUrl,
      ...credentials.map((credential) => "https://echo.example/path/" + credential),
      "Proxy-Authorization: Basic " + credentials.at(-1),
    ].join("\n");
    const { fetchImpl } = mockFetch(new Response(detail, { status: 502 }));
    const provider = new GatewayStreamModelProvider({ config: { ...anthropic, proxy, proxySource: "config" }, fetchImpl });
    const failure = await collect(provider).then(() => "", (error: Error) => error.message);
    expect(failure).toBe([
      "gateway: HTTP 502 · Failed to use http://[REDACTED]@proxy.example:8080",
      "Decoded URL http://[REDACTED]@proxy.example:8080",
      ...credentials.map(() => "https://echo.example/path/[REDACTED]"),
      "Proxy-Authorization: Basic [REDACTED]",
    ].join("\n"));
  }
});

test("enforces bindToolContext chat_id override, realPathWithin boundary, ToolAuthorizer and run_* orchestration guards", async () => {
  await withFixture(async (root) => {
    const config = fixtureConfig(root);
    const botHome = join(root, "qa-home");
    const allowedRepo = join(root, "allowed-repo");
    const outsideDir = join(root, "outside-secret");
    mkdirSync(botHome, { recursive: true });
    mkdirSync(allowedRepo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(botHome, "ok.txt"), "home content\n");
    writeFileSync(join(outsideDir, "secret.txt"), "TOP SECRET OUTSIDE\n");
    symlinkSync(join(outsideDir, "secret.txt"), join(botHome, "escape-link.txt"));

    const db = openDatabase(config.dbPath);
    try {
      const now = Date.now();
      db.run("INSERT INTO chats (chat_id, bot_id, channel, created_at, updated_at) VALUES ('qa-trusted', 'qa', 'herdr_local', ?, ?)", now, now);
      db.run(
        "INSERT INTO chat_turns (turn_id, chat_id, client_msg_id, user_text, turn_kind, status) VALUES"
        + " ('t-qa-1', 'qa-trusted', 'cm-qa-1', 'run check', 'user', 'running'),"
        + " ('t-qa-sum', 'qa-trusted', 'run_summary:r-qa', '[run:r-qa summary]', 'run_summary', 'queued')",
      );
      const descriptor: BotDescriptor = {
        botId: "qa",
        botDir: join(config.configDir, "bots", "qa"),
        name: "QA Bot",
        description: "Scoped QA bot",
        home: realpathSync(botHome),
        allowedRepos: [realpathSync(allowedRepo)],
        allowedTools: ["read_file", "board_upsert_item", "run_dispatch", "run_status", "run_cancel"],
        canDelegateTo: [],
        model: config.bot.model,
        gateway: config.bot.gateway,
      };
      const authorizer = createToolAuthorizer(db, descriptor);
      const controlPlane = new ControlPlane(db);
      const userContext: BotContext = { botId: "qa", chatId: "qa-trusted", turnId: "t-qa-1", turnKind: "user", principal: "bot" };

      const { fetchImpl, requests } = mockFetch(
        anthropicMessage(
          anthropicTool("forged", "board_upsert_item", { chat_id: "victim-chat", kind: "task", status: "working", title: "Scoped task" }),
          anthropicTool("read-ok", "read_file", { path: "ok.txt" }),
          anthropicTool("read-traverse", "read_file", { path: "../outside-secret/secret.txt" }),
          anthropicTool("read-symlink", "read_file", { path: "escape-link.txt" }),
          anthropicTool("denied-tool", "list_dir", { path: "." }),
          anthropicTool("run-ok", "run_dispatch", {
            chat_id: "victim-chat",
            objective: "Run scoped worker",
            dispatches: [{ repo_path: realpathSync(allowedRepo), title: "Check repo", task_spec: "Inspect" }],
          }),
        ),
        anthropicMessage({ type: "text", text: "done" }),
      );
      const provider = new GatewayStreamModelProvider({
        config: anthropic,
        fetchImpl,
        toolContext: {
          botId: "qa", cwd: botHome, botDescriptor: descriptor, toolAuthorizer: authorizer, controlPlane, db,
        },
      });
      await collect(provider, { ...request, chatId: "qa-trusted", turnId: "t-qa-1", botContext: userContext } as ModelStreamRequest);

      // Forged chat_id is completely ignored in favor of trusted BotContext.chatId.
      expect(db.query("SELECT chat_id, title FROM bot_items").get()).toEqual({ chat_id: "qa-trusted", title: "Scoped task" });
      expect(db.query("SELECT initiator_bot_id, origin_chat_id FROM bot_runs").get()).toEqual({
        initiator_bot_id: "qa", origin_chat_id: "qa-trusted",
      });

      const results = requests[1]!.body.messages.at(-1)!.content as readonly {
        tool_use_id: string; content: string; is_error?: boolean;
      }[];
      const byId = new Map(results.map((r) => [r.tool_use_id, r]));
      expect(byId.get("read-ok")?.content).toBe("home content\n");
      expect(byId.get("read-traverse")?.is_error).toBe(true);
      expect(byId.get("read-traverse")?.content).toContain("outside allowed bot directories");
      expect(byId.get("read-symlink")?.is_error).toBe(true);
      expect(byId.get("read-symlink")?.content).toContain("outside allowed bot directories");
      expect(byId.get("denied-tool")?.is_error).toBe(true);
      expect(byId.get("denied-tool")?.content).toContain("Permission denied for tool: list_dir");
      expect(byId.get("run-ok")?.is_error).toBeUndefined();
      const createdRun = JSON.parse(byId.get("run-ok")!.content) as { ok: boolean; run_id: string };
      expect(createdRun.ok).toBe(true);

      // During a run_summary turn, run_dispatch is omitted from tools and rejected if called directly.
      const summaryContext: BotContext = { ...userContext, turnId: "t-qa-sum", turnKind: "run_summary" };
      const sumFetch = mockFetch(
        anthropicMessage(
          anthropicTool("sum-dispatch", "run_dispatch", {
            objective: "Should fail",
            dispatches: [{ repo_path: realpathSync(allowedRepo), title: "Loop", task_spec: "No" }],
          }),
          anthropicTool("sum-status", "run_status", { run_id: createdRun.run_id }),
        ),
        anthropicMessage({ type: "text", text: "summary complete" }),
      );
      const sumProvider = new GatewayStreamModelProvider({
        config: anthropic,
        fetchImpl: sumFetch.fetchImpl,
        toolContext: {
          botId: "qa", cwd: botHome, botDescriptor: descriptor, toolAuthorizer: authorizer, controlPlane, db,
        },
      });
      await collect(sumProvider, { ...request, chatId: "qa-trusted", turnId: "t-qa-sum", botContext: summaryContext } as ModelStreamRequest);
      const advertised = sumFetch.requests[0]!.body.tools?.map((t) => t.name) ?? [];
      expect(advertised).not.toContain("run_dispatch");
      expect(advertised).toContain("run_status");
      const sumResults = sumFetch.requests[1]!.body.messages.at(-1)!.content as readonly {
        tool_use_id: string; content: string; is_error?: boolean;
      }[];
      const sumById = new Map(sumResults.map((r) => [r.tool_use_id, r]));
      expect(sumById.get("sum-dispatch")?.is_error).toBe(true);
      expect(sumById.get("sum-dispatch")?.content).toContain("Permission denied for tool: run_dispatch");
      expect(sumById.get("sum-status")?.is_error).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
