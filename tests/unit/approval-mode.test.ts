import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveApprovalRule } from "../../src/chat/approval-broker.ts";
import { claudeStreamArgs } from "../../src/chat/cli-adapters.ts";
import { effectivePermissionMode } from "../../src/chat/model-providers.ts";
import { modelConfigSchema, parseBotSettings, writePermissionMode } from "../../src/core/config.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "herdr-approval-mode-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("approval configuration", () => {
  it("defaults to no prompts and validates the mode, timeout bounds and bot ownership", () => {
    expect(parseBotSettings(undefined, "qa").model).toMatchObject({ permission_mode: "none", approval_timeout_ms: 300_000 });
    const ask = Buffer.from('[model]\npermission_mode = "ask"\n');
    expect(parseBotSettings(ask, "main").model.permission_mode).toBe("ask");
    expect(() => parseBotSettings(ask, "qa")).toThrow(/only supported for the main bot/u);
    expect(modelConfigSchema.safeParse({ permission_mode: "always" }).success).toBe(false);
    for (const timeout of [5_000, 3_600_000]) {
      expect(modelConfigSchema.parse({ approval_timeout_ms: timeout }).approval_timeout_ms).toBe(timeout);
    }
    for (const timeout of [4_999, 5_000.5, 3_600_001, "5000"]) {
      expect(modelConfigSchema.safeParse({ approval_timeout_ms: timeout }).success).toBe(false);
    }
  });

  it("enables approval only for main's Claude and Claude Carbon user turns", () => {
    for (const provider of ["claude", "claude-carbon"]) {
      expect(effectivePermissionMode("main", "user", provider, "ask")).toBe("ask");
      expect(effectivePermissionMode("main", "user", provider, "none")).toBe("none");
      expect(effectivePermissionMode("qa", "user", provider, "ask")).toBe("none");
      expect(effectivePermissionMode("main", "run_summary", provider, "ask")).toBe("none");
      expect(effectivePermissionMode("main", undefined, provider, "ask")).toBe("none");
    }
    for (const provider of ["gateway", "auto", "codex", "agy", "gemini", "deterministic"]) {
      expect(effectivePermissionMode("main", "user", provider, "ask")).toBe("none");
    }
  });

  it("inserts and replaces only the permission setting in all supported TOML forms", () => {
    const cases = [
      'allow_shell_launcher = false\r\n[model] # keep\r\nprovider = "claude"\r\n'
        + 'extra_allowed_tools = [\r\n  "Bash(km --version)",\r\n]\r\n[model.by_agent]\r\nclaude = "sonnet"\r\n',
      'model = { provider = "claude", extra_allowed_tools = ["Bash(km --version)"], by_agent = { claude = "sonnet" } } # keep\n',
      'model.provider = "claude"\n"model" . \'permission_mode\' = \'none\' # keep\n[model.by_agent]\nclaude = "sonnet"\n',
      'name = "test"\n[model.by_agent] # keep\nclaude = "sonnet"\n',
      'name = "test"\n[dlp] # keep\nsecrets = []',
    ];
    const path = join(root, "bot.toml");
    for (const source of cases) {
      writeFileSync(path, source);
      const original = Bun.TOML.parse(source) as { model?: object };
      expect(writePermissionMode(root, "ask", "main").permission_mode).toBe("ask");
      const edited = readFileSync(path, "utf8");
      expect(edited).toContain("# keep");
      expect(Bun.TOML.parse(edited)).toEqual({ ...original, model: { ...original.model, permission_mode: "ask" } });
      expect(writePermissionMode(root, "none", "main").permission_mode).toBe("none");
      expect(readFileSync(path, "utf8")).toBe(edited.replace('"ask"', '"none"'));
      expect(() => writePermissionMode(root, "ask", "qa")).toThrow(/only supported for the main bot/u);
      expect(readFileSync(path, "utf8")).toBe(edited.replace('"ask"', '"none"'));
    }
  });
});

it("keeps Claude's none matrix and permits host prompts in all four MCP and extra-rule combinations", () => {
  const mcp = join(root, "mcp.json");
  const missing = join(root, "missing.json");
  writeFileSync(mcp, '{"mcpServers":{}}');
  const base = "Read,Glob,Grep,mcp__herdr-bot__*";
  const rule = "Bash(km --version)";
  const cases = [
    { mcpConfigPath: missing, extraAllowedTools: [], none: ["--tools", ""], ask: [] },
    { mcpConfigPath: missing, extraAllowedTools: [rule], none: ["--tools", "Bash", "--allowedTools", rule], ask: ["--allowedTools", rule] },
    { mcpConfigPath: mcp, extraAllowedTools: [], none: ["--mcp-config", mcp, "--allowedTools", base], ask: ["--mcp-config", mcp, "--allowedTools", base] },
    { mcpConfigPath: mcp, extraAllowedTools: [rule, "Read", rule],
      none: ["--mcp-config", mcp, "--allowedTools", base + "," + rule], ask: ["--mcp-config", mcp, "--allowedTools", base + "," + rule] },
  ];
  for (const { none, ask, ...options } of cases) {
    for (const permissionMode of ["none", "ask"] as const) {
      const args = claudeStreamArgs("sonnet", "prefix", { ...options, permissionMode });
      expect(args.slice(args.indexOf("--permission-prompts") + 1, args.indexOf("--no-session-persistence")))
        .toEqual(permissionMode === "none" ? ["none", ...none] : ["host", "--permission-prompt-tool", "stdio", ...ask]);
    }
  }
});

describe("session approval rules", () => {
  const unsupported = { ruleKey: null, allowSessionSupported: false };

  it("matches WebFetch by lowercased hostname and WebSearch by tool name", () => {
    expect(deriveApprovalRule("WebSearch", { query: "test" })).toEqual({ ruleKey: "WebSearch", allowSessionSupported: true });
    expect(deriveApprovalRule("WebFetch", { url: " HTTPS://Example.COM:8443/docs?q=test " }))
      .toEqual({ ruleKey: "WebFetch(domain:example.com)", allowSessionSupported: true });
    expect(deriveApprovalRule("WebFetch", { url: "http://[::1]/" }))
      .toEqual({ ruleKey: "WebFetch(domain:[::1])", allowSessionSupported: true });
    for (const url of [undefined, 42, "", "/relative", "https://", "ftp://example.com", "file:///tmp/test"]) {
      expect(deriveApprovalRule("WebFetch", { url })).toEqual(unsupported);
    }
  });

  it("uses the exact trimmed Bash command up to 240 UTF-8 bytes", () => {
    const command = "echo " + "甲".repeat(78) + "a";
    expect(Buffer.byteLength(command)).toBe(240);
    expect(deriveApprovalRule("Bash", { command: " " + command + " " }))
      .toEqual({ ruleKey: "Bash(" + command + ")", allowSessionSupported: true });
    expect(deriveApprovalRule("Bash", { command: command + "a" })).toEqual(unsupported);
    expect(deriveApprovalRule("Bash", { command: "  " })).toEqual(unsupported);
    expect(deriveApprovalRule("Bash", {})).toEqual(unsupported);
    for (const operator of ["\n", "\r", ";", "|", "&", "\x60", "$(", ">", "<"]) {
      expect(deriveApprovalRule("Bash", { command: "echo " + operator + " fixture" })).toEqual(unsupported);
    }
    for (const tool of ["Edit", "Write", "BashOther", "mcp__test__fetch"]) {
      expect(deriveApprovalRule(tool, { command: "echo fixture" })).toEqual(unsupported);
    }
  });
});
