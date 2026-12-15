import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelStreamChunk, ModelStreamRequest } from "../../src/chat/contracts.ts";
import {
  buildGeminiPrompt, geminiJsonParser, GeminiStreamJsonModelProvider, geminiStreamArgs,
} from "../../src/chat/gemini-provider.ts";
import { computeLaunchSignature, type ResolvedCliLaunch } from "../../src/core/herdr-agents.ts";

let tempRoot = "";

beforeEach(() => {
  tempRoot = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "gemini-provider-test-"));
});

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function makeRequest(overrides: Partial<ModelStreamRequest> = {}): ModelStreamRequest {
  return {
    chatId: "main:home",
    turnId: "turn_1",
    frozenPrefix: "You are Herdr Bot.",
    prefixHash: "hash1",
    frozenMemoryEpoch: 1,
    dynamicContext: "Repo: herdr-bot",
    history: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    userText: "summarize changes",
    contextRefs: [],
    recalledMemories: [],
    ...overrides,
  };
}

async function collectChunks(iterable: AsyncIterable<ModelStreamChunk>): Promise<ModelStreamChunk[]> {
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

describe("geminiStreamArgs & buildGeminiPrompt", () => {
  it("builds exact headless plan-mode stream-json flags with optional model and extraArgs", () => {
    expect(geminiStreamArgs("")).toEqual(["-p", "", "-o", "stream-json", "--approval-mode", "plan", "--skip-trust"]);
    expect(geminiStreamArgs("   ")).toEqual(["-p", "", "-o", "stream-json", "--approval-mode", "plan", "--skip-trust"]);
    expect(geminiStreamArgs("gemini-2.5-pro", ["--sandbox"])).toEqual([
      "-p", "", "-o", "stream-json", "--approval-mode", "plan", "--skip-trust", "-m", "gemini-2.5-pro", "--sandbox",
    ]);
  });

  it("truncates oldest history while preserving current message under maxBytes UTF-8 cap", () => {
    const req = makeRequest({
      history: [
        { role: "user", content: "oldest-" + "A".repeat(120) },
        { role: "assistant", content: "older-" + "B".repeat(120) },
        { role: "user", content: "recent-question" },
        { role: "assistant", content: "recent-answer" },
      ],
      userText: "核心问题：请保留中文边界",
    });

    const prompt = buildGeminiPrompt(req, 260);
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(260);
    expect(prompt).toContain("核心问题：请保留中文边界");
    expect(prompt).not.toContain("oldest-AAAA");
    expect(prompt).not.toContain("\uFFFD");
  });
});

describe("geminiJsonParser", () => {
  it("parses init meta, ignores user echo, handles delta + full-snapshot dedup", () => {
    const parse = geminiJsonParser();

    expect(parse({ type: "init", model: "gemini-2.5-pro", session_id: "s1" })).toEqual({
      chunks: [{ kind: "meta", provider: "gemini", model: "gemini-2.5-pro" }],
    });

    // User prompt echo must be ignored.
    expect(parse({ type: "message", role: "user", content: "summarize changes" })).toBeUndefined();

    // Streaming delta pieces append directly.
    expect(parse({ type: "message", role: "assistant", delta: true, content: "Hello" })).toEqual({
      chunks: [{ kind: "delta", text: "Hello" }],
    });
    expect(parse({ type: "message", role: "assistant", delta: true, content: ", world" })).toEqual({
      chunks: [{ kind: "delta", text: ", world" }],
    });

    // Cumulative full snapshot deduplicates already-emitted prefix.
    expect(parse({ type: "message", role: "assistant", content: "Hello, world!" })).toEqual({
      chunks: [{ kind: "delta", text: "!" }],
    });
    // Exact duplicate snapshot produces nothing.
    expect(parse({ type: "message", role: "assistant", content: "Hello, world!" })).toBeUndefined();

    // Final result does not re-emit response when delta was already streamed.
    expect(parse({ type: "result", status: "success", response: "Hello, world!" })).toEqual({
      completed: true,
      chunks: [],
    });
  });

  it("parses thought/thinking and text array blocks with deduplication", () => {
    const parse = geminiJsonParser();

    expect(parse({
      type: "message",
      role: "assistant",
      content: [
        { type: "thought", text: "Step 1" },
        { type: "text", text: "Answer" },
      ],
    })).toEqual({
      chunks: [
        { kind: "thinking_delta", text: "Step 1" },
        { kind: "delta", text: "Answer" },
      ],
    });

    expect(parse({
      type: "message",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Step 1 -> Step 2" },
        { type: "text", text: "Answer done" },
      ],
    })).toEqual({
      chunks: [
        { kind: "thinking_delta", text: " -> Step 2" },
        { kind: "delta", text: " done" },
      ],
    });
  });

  it("pairs tool_use and tool_result by tool_id and redacts secrets", () => {
    const parse = geminiJsonParser(["super-secret-token"]);

    expect(parse({
      type: "tool_use",
      tool_id: "call_1",
      tool_name: "read_file",
      parameters: { path: "README.md", token: "super-secret-token" },
    })).toEqual({
      chunks: [{
        kind: "tool_event",
        payload: {
          id: "call_1",
          tool: "read_file",
          summary: '{"path":"README.md","token":"[REDACTED]"}',
          state: "running",
        },
      }],
    });

    expect(parse({
      type: "tool_result",
      tool_id: "call_1",
      status: "success",
      output: "ok with super-secret-token",
    })).toEqual({
      chunks: [{
        kind: "tool_event",
        payload: {
          id: "call_1",
          tool: "read_file",
          state: "done",
          detail: "ok with [REDACTED]",
        },
      }],
    });

    parse({ type: "tool_use", tool_id: "call_2", tool_name: "grep" });
    expect(parse({
      type: "tool_result",
      tool_id: "call_2",
      status: "error",
      error: { message: "denied" },
    })).toEqual({
      chunks: [{
        kind: "tool_event",
        payload: { id: "call_2", tool: "grep", state: "error", detail: "denied" },
      }],
    });
  });

  it("tags shell commands on both the tool_use and id-only tool_result frames", () => {
    const parse = geminiJsonParser();
    expect(parse({ type: "tool_use", tool_id: "shell", tool_name: "run_shell_command" })).toEqual({
      chunks: [{ kind: "tool_event", payload: { id: "shell", tool: "run_shell_command", tool_kind: "command_execution", state: "running" } }],
    });
    expect(parse({ type: "tool_result", tool_id: "shell", status: "success" })).toEqual({
      chunks: [{ kind: "tool_event", payload: { id: "shell", tool: "run_shell_command", tool_kind: "command_execution", state: "done" } }],
    });
  });

  it("ignores warnings & unknown frames, throws on fatal errors, and emits fallback result text when needed", () => {
    const parse = geminiJsonParser(["tok-999"]);
    expect(parse({ type: "unknown_future_event", foo: 1 })).toBeUndefined();
    expect(parse({ type: "error", severity: "warning", message: "minor notice" })).toBeUndefined();
    expect(() => parse({ type: "error", severity: "error", message: "bad key tok-999" })).toThrow("bad key [REDACTED]");

    const parseFallback = geminiJsonParser();
    expect(parseFallback({ type: "result", status: "success", response: "fallback reply" })).toEqual({
      completed: true,
      chunks: [{ kind: "delta", text: "fallback reply" }],
    });

    const parseFailedResult = geminiJsonParser();
    expect(() => parseFailedResult({ type: "result", status: "error", error: { message: "quota exceeded" } }))
      .toThrow("quota exceeded");
  });
});

describe("GeminiStreamJsonModelProvider process streaming", () => {
  it("streams via ResolvedCliLaunch argvPrefix + envOverrides, filters non-JSON preamble, and allows natural exit", async () => {
    const cleanupMarker = join(tempRoot, "natural-exit-done.txt");
    const capturePath = join(tempRoot, "captured.json");
    const script = [
      'const fs = require("node:fs");',
      'const stdin = fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ argv: process.argv.slice(1), stdin, customEnv: process.env.CUSTOM_FLAG }));',
      'process.stdout.write("Loaded cached credentials.\\n");',
      'process.stdout.write("Warning: non-json diagnostic line\\n");',
      'process.stdout.write(JSON.stringify({ type: "init", model: "gemini-2.5-pro" }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "message", role: "user", content: stdin }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "message", role: "assistant", delta: true, content: "Part 1 " }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "message", role: "assistant", delta: true, content: "Part 2" }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "result", status: "success", response: "Part 1 Part 2" }) + "\\n");',
      // Stay alive briefly after result to prove provider waits for natural exit instead of immediate SIGKILL.
      'setTimeout(() => { fs.writeFileSync(process.env.MARKER_PATH, "flushed"); process.exit(0); }, 80);',
    ].join("\n");

    const launch: ResolvedCliLaunch = {
      id: "gemini",
      protocol: "gemini",
      command: process.execPath,
      argvPrefix: ["-e", script, "--"],
      source: "bot-config",
      displayTarget: "bun -e <mock>",
      launchSignature: computeLaunchSignature({ command: process.execPath, argvPrefix: ["-e", script, "--"], source: "bot-config" }),
      envOverrides: { CUSTOM_FLAG: "from-launch", CAPTURE_PATH: capturePath, MARKER_PATH: cleanupMarker },
    };

    const provider = new GeminiStreamJsonModelProvider({ launch, cwd: tempRoot, naturalExitGraceMs: 1_500 });
    const chunks = await collectChunks(provider.stream(makeRequest({ model: "gemini-2.5-pro" })));

    expect(chunks).toEqual([
      { kind: "meta", provider: "gemini", model: "gemini-2.5-pro" },
      { kind: "delta", text: "Part 1 " },
      { kind: "delta", text: "Part 2" },
    ]);
    expect(existsSync(cleanupMarker)).toBe(true);
    expect(readFileSync(cleanupMarker, "utf8")).toBe("flushed");

    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
      argv: string[]; stdin: string; customEnv: string;
    };
    expect(captured.customEnv).toBe("from-launch");
    expect(captured.argv).toEqual([
      "-p", "", "-o", "stream-json", "--approval-mode", "plan", "--skip-trust", "-m", "gemini-2.5-pro",
    ]);
    expect(captured.stdin).toContain("You are Herdr Bot.");
    expect(captured.stdin).toContain("summarize changes");
  });

  it("gracefully terminates hung child after naturalExitGraceMs once result frame is received", async () => {
    const script = [
      'process.stdout.write(JSON.stringify({ type: "message", role: "assistant", delta: true, content: "done text" }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "result", status: "success" }) + "\\n");',
      'setInterval(() => {}, 10_000);',
    ].join("\n");

    const launch: ResolvedCliLaunch = {
      id: "gemini", protocol: "gemini", command: process.execPath, argvPrefix: ["-e", script, "--"],
      source: "bot-config", displayTarget: "bun -e <hang>", launchSignature: "0123456789abcdef",
    };
    const provider = new GeminiStreamJsonModelProvider({ launch, naturalExitGraceMs: 80, sigtermGraceMs: 80 });
    const started = Date.now();
    const chunks = await collectChunks(provider.stream(makeRequest()));
    expect(chunks).toEqual([{ kind: "delta", text: "done text" }]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reports redacted error on non-zero exit code and supports AbortSignal cancellation", async () => {
    const failScript = 'process.stderr.write("auth failed for secret-gemini-key-42\\n"); process.exit(2);';
    const failProvider = new GeminiStreamJsonModelProvider({
      launch: {
        id: "gemini", protocol: "gemini", command: process.execPath, argvPrefix: ["-e", failScript, "--"],
        source: "bot-config", displayTarget: "bun -e <fail>", launchSignature: "fedcba9876543210",
      },
      secrets: ["secret-gemini-key-42"],
    });

    let errMessage = "";
    try {
      await collectChunks(failProvider.stream(makeRequest()));
    } catch (error) {
      errMessage = error instanceof Error ? error.message : String(error);
    }
    expect(errMessage).toContain("gemini:");
    expect(errMessage).toContain("exited with code 2");
    expect(errMessage).toContain("[REDACTED]");
    expect(errMessage).not.toContain("secret-gemini-key-42");

    // AbortSignal test
    const slowScript = [
      'process.stdout.write(JSON.stringify({ type: "init", model: "gemini-2.5-flash" }) + "\\n");',
      'setInterval(() => {}, 10_000);',
    ].join("\n");
    const slowProvider = new GeminiStreamJsonModelProvider({
      launch: {
        id: "gemini", protocol: "gemini", command: process.execPath, argvPrefix: ["-e", slowScript, "--"],
        source: "bot-config", displayTarget: "bun -e <slow>", launchSignature: "1111222233334444",
      },
    });
    const controller = new AbortController();
    const received: ModelStreamChunk[] = [];
    let aborted = false;
    try {
      for await (const chunk of slowProvider.stream(makeRequest(), controller.signal)) {
        received.push(chunk);
        controller.abort(new Error("user cancelled"));
      }
    } catch (error) {
      aborted = error instanceof Error && error.message.includes("user cancelled");
    }
    expect(received).toEqual([{ kind: "meta", provider: "gemini", model: "gemini-2.5-flash" }]);
    expect(aborted).toBe(true);
  });

  it("supports plain binary path option without ResolvedCliLaunch", async () => {
    const fakeBin = join(tempRoot, "fake-gemini.sh");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'cat >/dev/null',
        'printf \'{"type":"init","model":"gemini-2.5-flash"}\\n\'',
        'printf \'{"type":"result","status":"success","response":"from plain binary"}\\n\'',
      ].join("\n") + "\n",
    );
    chmodSync(fakeBin, 0o755);

    const provider = new GeminiStreamJsonModelProvider({ binary: fakeBin, cwd: tempRoot });
    const chunks = await collectChunks(provider.stream(makeRequest()));
    expect(chunks).toEqual([
      { kind: "meta", provider: "gemini", model: "gemini-2.5-flash" },
      { kind: "delta", text: "from plain binary" },
    ]);
  });
});
