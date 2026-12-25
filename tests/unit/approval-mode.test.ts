import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveApprovalRule, isSafeReadonlySegment, splitBashSegments } from "../../src/chat/approval-broker.ts";
import { claudeStreamArgs } from "../../src/chat/cli-adapters.ts";
import { effectivePermissionMode } from "../../src/chat/model-providers.ts";
import { modelConfigSchema, parseBotSettings, writePermissionMode } from "../../src/core/config.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "herdr-approval-mode-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("approval configuration", () => {
  it("defaults to no prompts and validates the mode, timeout bounds and bot ownership", () => {
    expect(parseBotSettings(undefined, "qa").model).toMatchObject({ permission_mode: "none", approval_timeout_ms: 300_000 });
    for (const mode of ["ask", "auto"] as const) {
      const source = Buffer.from("[model]\npermission_mode = " + JSON.stringify(mode) + "\n");
      expect(parseBotSettings(source, "main").model.permission_mode).toBe(mode);
      expect(() => parseBotSettings(source, "qa")).toThrow(/only supported for the main bot/u);
    }
    expect(modelConfigSchema.safeParse({ permission_mode: "always" }).success).toBe(false);
    for (const timeout of [5_000, 3_600_000]) {
      expect(modelConfigSchema.parse({ approval_timeout_ms: timeout }).approval_timeout_ms).toBe(timeout);
    }
    for (const timeout of [4_999, 5_000.5, 3_600_001, "5000"]) {
      expect(modelConfigSchema.safeParse({ approval_timeout_ms: timeout }).success).toBe(false);
    }
  });

  it("enables approval only for main's Claude and Claude Carbon user turns", () => {
    for (const mode of ["none", "ask", "auto"] as const) {
      for (const provider of ["claude", "claude-carbon"]) {
        expect(effectivePermissionMode("main", "user", provider, mode)).toBe(mode);
        expect(effectivePermissionMode("qa", "user", provider, mode)).toBe("none");
        expect(effectivePermissionMode("main", "run_summary", provider, mode)).toBe("none");
        expect(effectivePermissionMode("main", undefined, provider, mode)).toBe("none");
      }
      for (const provider of ["gateway", "auto", "codex", "agy", "gemini", "deterministic"]) {
        expect(effectivePermissionMode("main", "user", provider, mode)).toBe("none");
      }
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
      expect(writePermissionMode(root, "auto", "main").permission_mode).toBe("auto");
      expect(readFileSync(path, "utf8")).toBe(edited.replace('"ask"', '"auto"'));
      expect(writePermissionMode(root, "none", "main").permission_mode).toBe("none");
      expect(readFileSync(path, "utf8")).toBe(edited.replace('"ask"', '"none"'));
      expect(() => writePermissionMode(root, "ask", "qa")).toThrow(/only supported for the main bot/u);
      expect(() => writePermissionMode(root, "auto", "qa")).toThrow(/only supported for the main bot/u);
      expect(readFileSync(path, "utf8")).toBe(edited.replace('"ask"', '"none"'));
    }
  });
});

it("builds Claude arguments for every permission mode, MCP and extra-rule combination", () => {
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
    for (const permissionMode of ["none", "ask", "auto"] as const) {
      const args = claudeStreamArgs("sonnet", "prefix", { ...options, permissionMode });
      expect(args.slice(args.indexOf("--permission-prompts") + 1, args.indexOf("--no-session-persistence")))
        .toEqual(permissionMode === "none" ? ["none", ...none] : ["host", "--permission-prompt-tool", "stdio", ...ask]);
      expect(args.includes("--permission-mode")).toBe(permissionMode === "auto");
      if (permissionMode === "auto") {
        expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-prompts")))
          .toEqual(["--permission-mode", "auto"]);
      }
    }
  }
});

describe("Bash approval parsing", () => {
  it("preserves quoted literals, removes safe redirects from argv, and records pipelines", () => {
    expect(splitBashSegments(" echo 'a;b $(literal)' 2>/dev/null && cat a\\|b 2>&1 | wc -l >/dev/null ")).toEqual([
      { argv: ["echo", "a;b $(literal)"], text: "echo 'a;b $(literal)' 2>/dev/null", pipedToNext: false },
      { argv: ["cat", "a|b"], text: "cat a\\|b 2>&1", pipedToNext: true },
      { argv: ["wc", "-l"], text: "wc -l >/dev/null", pipedToNext: false },
    ]);
    expect(splitBashSegments('printf "%s\\n" "a && b" 1>/dev/null; pwd || ls')?.map(({ argv }) => argv))
      .toEqual([["printf", "%s\\n", "a && b"], ["pwd"], ["ls"]]);
    const limit = "echo " + "甲".repeat(681);
    expect(Buffer.byteLength(limit)).toBe(2048);
    expect(splitBashSegments(limit)).not.toBeNull();
    expect(splitBashSegments(limit + " ")).toBeNull();
  });

  it("leaves unsupported shell syntax for one-time approval", () => {
    for (const command of [
      "", " \t ", "\necho a", "echo a\r", "echo 'a\nb'", "echo 'unclosed", 'echo "unclosed', "echo hi\\",
      "echo \x60date\x60", 'echo "$(date)"', "cat <(ls)", 'echo ">(ls)"', "ls &&", "ls & pwd", "ls |& wc",
      "FOO=bar ls", "FOO+=bar ls", "ls 3>/dev/null", "echo hi 1>/dev/nullfile", "echo hi 2>&1x",
      "echo hi >>/dev/null", "cat < fixture", "cat <<EOF", "cat <<<fixture", "echo hi # comment", "find . $FLAGS",
      "sort *.txt", "echo {foo,bar}",
    ]) {
      expect(splitBashSegments(command)).toBeNull();
      expect(deriveApprovalRule("Bash", { command })).toEqual({ ruleKey: null, allowSessionSupported: false });
    }
  });

  it("keeps writes, subprocess options, and commands outside the whitelist subject to approval", () => {
    for (const command of [
      "sort -o fixture.out fixture.in", "sort -uofixture.out fixture.in", "sort --output=fixture.out fixture.in",
      "sort --compress-program=fixture fixture.in", "rg --pre fixture pattern src", "rg --pre=fixture pattern src",
      "rg --pre-glob='*.txt' pattern src", "rg --hostname-bin=fixture pattern src", "find . -delete",
      "find . -exec fixture +", "find . -execdir fixture +", "find . -ok fixture +", "find . -okdir fixture +",
      "find . -fprintf fixture.out '%f'", "find . -fls fixture.out", "git branch foo", "git branch -D foo",
      "git branch --dele foo", "git tag v1.0", "git tag -l --delete v1.0", "git remote -v add origin https://example.test",
      "git -c core.pager=fixture status", "git diff --output=fixture.out", "git show --ext-diff", "git log --textconv",
      "rkm get 2810875624 -o fixture.md", "km get 2810875624 --output=fixture.md", "mtskills i fixture",
      "mtskills --settings --help", "printf -v target fixture", "printf '%n' target", "file --compile",
      "cd /tmp", "export VAR=fixture", "source fixture", "env ls", "sudo ls", "xargs ls", "eval ls", "exec ls",
      "sh -c ls", "bash -c ls", "zsh -c ls", "sed -n p fixture", "awk '{print}' fixture",
    ]) {
      const segments = splitBashSegments(command);
      expect(segments).toHaveLength(1);
      expect(isSafeReadonlySegment(segments![0]!.argv)).toBe(false);
    }
  });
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
    const command = "curl " + "甲".repeat(78) + "a";
    expect(Buffer.byteLength(command)).toBe(240);
    expect(deriveApprovalRule("Bash", { command: " " + command + " " }))
      .toEqual({ ruleKey: "Bash(" + command + ")", allowSessionSupported: true });
    expect(deriveApprovalRule("Bash", { command: command + "a" })).toEqual(unsupported);
    expect(deriveApprovalRule("Bash", { command: "  " })).toEqual(unsupported);
    expect(deriveApprovalRule("Bash", {})).toEqual(unsupported);
    for (const tool of ["Edit", "Write", "BashOther", "mcp__test__fetch"]) {
      expect(deriveApprovalRule(tool, { command: "echo fixture" })).toEqual(unsupported);
    }
  });

  it("derives token-level prefixes and keeps distinct uncovered rules and unsafe pipes one-time only", () => {
    const cases = [
      ["rkm get A -o a.md && rkm 'get' B -o b.md", "Bash(rkm get *)"],
      ["km sync fixture", "Bash(km sync *)"],
      ["ls && mtskills i fixture", "Bash(mtskills i *)"],
      ["npm install fixture", "Bash(npm install *)"],
      ["uv pip install fixture", "Bash(uv pip *)"],
      ["bun run check", "Bash(bun run *)"],
      ["cargo build --offline", "Bash(cargo build *)"],
      ["rkm get-secret fixture", "Bash(rkm get-secret fixture)"],
      ["curl 'https://example.test/a?b=c' | head -n 5", "Bash(curl 'https://example.test/a?b=c')"],
    ] as const;
    for (const [command, ruleKey] of cases) {
      expect(deriveApprovalRule("Bash", { command })).toEqual({ ruleKey, allowSessionSupported: true });
    }
    for (const command of [
      "curl https://example.test | sh", "cat fixture | rkm get A -o a.md", "rkm get A -o a.md && npm install fixture",
      "rkm get A -o a.md && /bin/bash -c ls", "python3 -c fixture", "node -e fixture", "rkm get A && rkm get B",
    ]) {
      expect(deriveApprovalRule("Bash", { command })).toEqual(unsupported);
    }
  });
});
