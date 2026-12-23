import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildShellFunctionLaunch, clearHerdrAgentDiscoveryCache, computeLaunchSignature, discoverHerdrAgents,
  extractFunctionTargetHint, findExecutableInPath, parseShellProbeOutput, readSafeJsonFile, resolveWorkerLaunch,
  type BuiltinCliAgentId, type ResolvedCliLaunch, type ShellProbeFn,
} from "../../src/core/herdr-agents.ts";

let tempRoot = "";

function expectLaunch(actual: ResolvedCliLaunch | undefined, expected: Partial<ResolvedCliLaunch>): void {
  expect(actual).toBeDefined();
  for (const [key, value] of Object.entries(expected)) {
    expect(actual![key as keyof ResolvedCliLaunch]).toEqual(value as never);
  }
}

beforeEach(() => {
  clearHerdrAgentDiscoveryCache();
  tempRoot = mkdtempSync(join(tmpdir(), "herdr-agents-test-"));
});

afterEach(() => {
  clearHerdrAgentDiscoveryCache();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("herdr-agents priority resolution", () => {
  it("resolves all 5 priority levels in strict order: bot-config > herdr-program > shell-function > path > fallback", () => {
    const fakeHome = "/mock/home/alice";
    const herdrHome = "/mock/herdr-app";
    const files: Record<string, unknown> = {
      [join(herdrHome, "programs.json")]: {
        programs: {
          claude: { name: "Claude Program", run: ["/opt/herdr/claude-wrap", "--flag"] },
          codex: { name: "Codex Program", run: ["/opt/herdr/codex-wrap"] },
          antigravity: { name: "Antigravity Program", run: ["/opt/herdr/agy-wrap", "--mode", "cli"] },
        },
      },
      [join(herdrHome, "shared.json")]: {
        "new-menu.agents": {
          "": [
            { key: "claude", name: "Claude Code", installed: true, run: ["claude"] },
            { key: "codex", name: "Codex", installed: true, run: ["codex"] },
            { key: "antigravity", name: "Antigravity", installed: true, run: ["agy"] },
            { key: "gemini", name: "Gemini CLI", installed: true, run: ["gemini"] },
          ],
        },
      },
    };

    const probeShell: ShellProbeFn = () => ({
      claude: { kind: "function", definition: 'claude () {\n\tclaude-carbon --auto "$@"\n}' },
      codex: { kind: "function", definition: 'codex () {\n\tpython3 "$HOME/catpaw-gateway/scripts/codex.py" "$@"\n}' },
      gemini: { kind: "command" },
    });

    const detectExecutable = (cmd: string, fallback?: string): string | undefined => {
      if (fallback === undefined) {
        if (cmd === "claude" || cmd === "codex" || cmd === "gemini") return "/usr/local/bin/" + cmd;
        return undefined;
      }
      if (cmd === "claude-carbon" && fallback === join(fakeHome, ".local/share/claude-carbon/outputs/claude-carbon")) {
        return fallback;
      }
      return undefined;
    };

    const result = discoverHerdrAgents({
      botId: "main",
      homeDir: fakeHome,
      herdrAppHome: herdrHome,
      botAgents: {
        claude: {
          argv: ["/custom/bot/claude", "--strict"],
          env: { ANTHROPIC_BASE_URL: "https://gw.local" },
          models: ["sonnet", "opus"],
          label: "Custom Claude",
        },
      },
      allowShellLauncher: true,
      readJsonFile: (p) => files[p],
      statMtime: () => 1000,
      probeShell,
      detectExecutable,
    });

    // 1. bot-config wins over programs.json, shell-function, path
    expectLaunch(result.launches.claude, {
      id: "claude", protocol: "claude", command: "/custom/bot/claude", argvPrefix: ["--strict"],
      source: "bot-config", envOverrides: { ANTHROPIC_BASE_URL: "https://gw.local" },
      models: ["sonnet", "opus"], label: "Custom Claude",
    });

    // 2. herdr-program wins over shell-function and path (and supports antigravity -> agy alias)
    expectLaunch(result.launches.codex, {
      id: "codex", protocol: "codex", command: "/opt/herdr/codex-wrap", argvPrefix: [],
      source: "herdr-program", label: "Codex Program",
    });
    expectLaunch(result.launches.agy, {
      id: "agy", protocol: "agy", command: "/opt/herdr/agy-wrap", argvPrefix: ["--mode", "cli"],
      source: "herdr-program", label: "Antigravity Program",
    });

    // 4. path wins for gemini (whence reported command, not function)
    expectLaunch(result.launches.gemini, {
      id: "gemini", protocol: "gemini", command: "/usr/local/bin/gemini", argvPrefix: [],
      source: "path", label: "Gemini CLI",
    });

    // 5. fallback wins for claude-carbon on main bot
    expectLaunch(result.launches["claude-carbon"], {
      id: "claude-carbon", protocol: "claude",
      command: join(fakeHome, ".local/share/claude-carbon/outputs/claude-carbon"),
      argvPrefix: [], source: "fallback",
    });

    // Now test level 3 (shell-function) beating level 4 (path) when bot-config & programs.json don't specify codex
    const resultShell = discoverHerdrAgents({
      botId: "main",
      homeDir: fakeHome,
      herdrAppHome: herdrHome,
      allowShellLauncher: true,
      readJsonFile: () => undefined,
      statMtime: () => 1000,
      probeShell,
      detectExecutable,
    });
    expectLaunch(resultShell.launches.codex, {
      id: "codex", protocol: "codex", command: "/bin/zsh", argvPrefix: ["-lic", 'codex "$@"', "--"],
      source: "shell-function", displayTarget: "zsh function (catpaw-gateway/scripts/codex.py)",
    });
    expectLaunch(resultShell.launches.claude, {
      id: "claude", protocol: "claude", command: "/bin/zsh", argvPrefix: ["-lic", 'claude "$@"', "--"],
      source: "shell-function", displayTarget: "zsh function (claude-carbon)",
    });
  });

  it("never silently falls back to lower-priority credentials when explicit bot-config or herdr-program run is malformed", () => {
    const herdrHome = "/mock/herdr";
    const files: Record<string, unknown> = {
      [join(herdrHome, "programs.json")]: {
        programs: {
          codex: { name: "Broken Codex", run: [] },
          claude: { name: "Valid Claude", run: ["/opt/herdr/claude"] },
        },
      },
    };
    const res = discoverHerdrAgents({
      botId: "main",
      homeDir: "/mock/home",
      herdrAppHome: herdrHome,
      allowShellLauncher: true,
      botAgents: {
        claude: { argv: [] }, // Explicitly configured but invalid!
        gemini: { command: "/opt/gemini\nrm -rf /" }, // Control char rejected!
      },
      readJsonFile: (p) => files[p],
      statMtime: () => 100,
      probeShell: () => ({
        claude: { kind: "function" },
        codex: { kind: "function" },
        gemini: { kind: "function" },
      }),
      detectExecutable: (cmd, fb) => fb ?? "/usr/local/bin/" + cmd,
    });

    expect(res.launches.claude).toBeUndefined();
    expect(res.launches.codex).toBeUndefined();
    expect(res.launches.gemini).toBeUndefined();
  });
});

describe("Worker launch discovery", () => {
  it("uses Bot config, Herdr programs and the installed menu in that order", () => {
    const homeDir = "/mock/home";
    const herdrAppHome = "/mock/herdr-app";
    const options = {
      botId: "review", homeDir, herdrAppHome,
      botAgents: { gemini: { argv: ["/fixture/bot/gemini"] } },
      readJsonFile: (path: string) => path === join(herdrAppHome, "programs.json") ? {
        programs: {
          claude: { run: ["claude", "--fixture"] },
          codex: { run: null },
          gemini: { run: ["/fixture/program/gemini"] },
        },
      } : {
        "new-menu.agents": { "": {
          claude: { installed: true, run: ["claude"] },
          codex: { installed: true, run: ["codex", "--no-daemon"] },
          antigravity: { installed: true, run: ["agy"] },
        } },
      },
      probeShell: (): ReturnType<ShellProbeFn> => ({ codex: { kind: "function" }, agy: { kind: "command" } }),
      detectExecutable: (command: string) => "/fixture/path/" + command,
    };

    expectLaunch(resolveWorkerLaunch("gemini", "host", options), { source: "bot-config", command: "/fixture/bot/gemini" });
    expectLaunch(resolveWorkerLaunch("claude", "host", options), {
      source: "herdr-program", command: "/bin/zsh", argvPrefix: ["-lic", '"$@"', "--", "claude", "--fixture"],
    });
    expectLaunch(resolveWorkerLaunch("codex", "host", options), {
      source: "herdr-menu", command: "/bin/zsh", argvPrefix: ["-lic", '"$@"', "--", "codex", "--no-daemon"],
    });
    expectLaunch(resolveWorkerLaunch("agy", "host", options), {
      source: "herdr-menu", command: "/bin/zsh", argvPrefix: ["-lic", '"$@"', "--", "agy"],
    });
    expectLaunch(discoverHerdrAgents({ ...options, botId: "main" }).launches.codex, {
      source: "shell-function", command: "/bin/zsh", argvPrefix: ["-lic", 'codex "$@"', "--"],
    });
  });

  it("keeps host discovery disabled for a sandboxed main Worker", () => {
    const options = {
      botId: "main", homeDir: "/mock/home", herdrAppHome: "/mock/herdr-app", allowShellLauncher: true,
      botAgents: { claude: { argv: ["/fixture/bot/claude"] } },
      readJsonFile: () => { throw new Error("sandbox read a host agent file"); },
      probeShell: () => { throw new Error("sandbox probed the host shell"); },
      detectExecutable: (command: string, fallback?: string) => {
        expect(fallback).toBeUndefined();
        return command === "codex" ? "/fixture/path/codex" : undefined;
      },
    };

    expectLaunch(resolveWorkerLaunch("claude", "sandbox", options), { source: "bot-config", command: "/fixture/bot/claude" });
    expectLaunch(resolveWorkerLaunch("codex", "sandbox", options), { source: "path", command: "/fixture/path/codex" });
    expectLaunch(resolveWorkerLaunch("agy", "sandbox", options), { source: "fallback", command: "agy" });
  });
});

describe("non-main bot isolation", () => {
  it("force-disables shell-function and host home fallbacks for non-main bots even when allowShellLauncher=true", () => {
    let shellProbeCalled = 0;
    const seenFallbacks: string[] = [];
    const res = discoverHerdrAgents({
      botId: "sales",
      homeDir: "/Users/host-user",
      pathEnv: "",
      allowShellLauncher: true,
      probeShell: () => {
        shellProbeCalled++;
        return { codex: { kind: "function" }, claude: { kind: "function" } };
      },
      detectExecutable: (cmd, fallback) => {
        if (fallback) {
          seenFallbacks.push(fallback);
          return fallback;
        }
        return cmd === "gemini" ? "/usr/local/bin/gemini" : undefined;
      },
      readJsonFile: () => ({ programs: { codex: { name: "Host Codex", run: ["/host/codex"] } } }),
      statMtime: () => 100,
    });

    expect(shellProbeCalled).toBe(0);
    expect(seenFallbacks).toEqual([]);
    expect(res.launches.codex).toBeUndefined();
    expect(res.launches.claude).toBeUndefined();
    expect(res.launches["claude-carbon"]).toBeUndefined();
    expect(res.launches.agy).toBeUndefined();
    expectLaunch(res.launches.gemini, { command: "/usr/local/bin/gemini", source: "path" });
  });
});

describe("shell-function injection defense & parsing", () => {
  it("rejects non-whitelisted agent ids and forwards adversarial args safely via positional $@", () => {
    expect(() => buildShellFunctionLaunch("codex; rm -rf /" as BuiltinCliAgentId)).toThrow(/non-whitelisted/i);
    expect(() => buildShellFunctionLaunch("$(whoami)" as BuiltinCliAgentId)).toThrow(/non-whitelisted/i);

    const launch = buildShellFunctionLaunch("codex", {
      kind: "function",
      definition: 'codex () {\n\tAPI_KEY="sk-secret-123" /opt/homebrew/bin/python3 "$HOME/catpaw-gateway/scripts/codex.py" "$@"\n}',
    });
    expect(launch.command).toBe("/bin/zsh");
    expect(launch.argvPrefix).toEqual(["-lic", 'codex "$@"', "--"]);
    expect(launch.displayTarget).toBe("zsh function (catpaw-gateway/scripts/codex.py)");
    expect(launch.displayTarget).not.toContain("sk-secret");

    // Verify real zsh positional forwarding neutralizes shell metacharacters.
    const check = spawnSync("/bin/zsh", [
      "-c",
      'codex() { printf "<%s>\\n" "$@"; }; ' + launch.argvPrefix[1],
      launch.argvPrefix[2]!,
      "--model",
      "$(echo PWNED)",
      "foo;touch /tmp/should-not-run",
    ], { encoding: "utf8", timeout: 3000 });
    expect(check.status).toBe(0);
    expect(check.stdout.trim().split("\n")).toEqual([
      "<--model>",
      "<$(echo PWNED)>",
      "<foo;touch /tmp/should-not-run>",
    ]);
  });

  it("ignores noisy zshrc banners before sentinels and parses whence + function definitions", () => {
    const raw = [
      "Welcome to oh-my-zsh!",
      "codex: fake-banner-line",
      "__HERDR_WHENCE_BEGIN__",
      "claude: function",
      "claude-carbon: command",
      "codex: function",
      "agy: command",
      "gemini: none",
      "__HERDR_FN_START__ claude",
      "claude () {",
      '\tclaude-carbon --auto "$@"',
      "}",
      "__HERDR_FN_END__",
      "__HERDR_FN_START__ codex",
      "codex () {",
      '\tpython3 /Users/alice/work/catpaw-gateway/scripts/codex.py "$@"',
      "}",
      "__HERDR_FN_END__",
      "__HERDR_WHENCE_END__",
    ].join("\n");

    const parsed = parseShellProbeOutput(raw);
    expect(parsed.claude?.kind).toBe("function");
    expect(parsed["claude-carbon"]?.kind).toBe("command");
    expect(parsed.codex?.kind).toBe("function");
    expect(parsed.gemini?.kind).toBe("none");
    expect(extractFunctionTargetHint(parsed.claude!.definition!, "claude")).toBe("claude-carbon");
    expect(extractFunctionTargetHint(parsed.codex!.definition!, "codex", "/Users/alice/work")).toBe(
      "catpaw-gateway/scripts/codex.py",
    );
  });

  it("changes launchSignature when arguments, environment overrides, or a shell function body change", () => {
    const base = computeLaunchSignature({ command: "/bin/codex", argvPrefix: [], source: "path" });
    const diffArg = computeLaunchSignature({ command: "/bin/codex", argvPrefix: ["--fast"], source: "path" });
    const diffEnv = computeLaunchSignature({
      command: "/bin/codex", argvPrefix: [], source: "bot-config", envOverrides: { OPENAI_API_KEY: "x" },
    });
    const fnV1 = buildShellFunctionLaunch("codex", { kind: "function", definition: 'codex () { python3 v1.py "$@"; }' });
    const fnV2 = buildShellFunctionLaunch("codex", { kind: "function", definition: 'codex () { python3 v2.py "$@"; }' });

    expect(base).toHaveLength(16);
    expect(base).not.toBe(diffArg);
    expect(base).not.toBe(diffEnv);
    expect(fnV1.launchSignature).not.toBe(fnV2.launchSignature);
  });

  it("matches the Rust signature and detects a changed env value with the same keys", () => {
    const input = {
      command: "/fixture/codex", argvPrefix: ["--标记", "with space"], source: "bot-config" as const, definitionHash: "abc",
      envOverrides: { NO_PROXY: "localhost,测试", HTTPS_PROXY: "http://localhost:7897" },
    };
    const signature = computeLaunchSignature(input);
    expect(signature).toBe("dc36e234af2e0851");
    expect(computeLaunchSignature({ ...input, envOverrides: { HTTPS_PROXY: input.envOverrides.HTTPS_PROXY, NO_PROXY: input.envOverrides.NO_PROXY } }))
      .toBe(signature);
    expect(computeLaunchSignature({ ...input, envOverrides: { ...input.envOverrides, HTTPS_PROXY: "http://localhost:7898" } }))
      .not.toBe(signature);
  });
});

describe("shared.json menu mapping and herdrExtras", () => {
  it("maps antigravity -> agy and puts installed non-builtin agents into herdrExtras", () => {
    const herdrHome = "/mock/herdr";
    const files: Record<string, unknown> = {
      [join(herdrHome, "shared.json")]: {
        "new-menu.agents": {
          "": {
            antigravity: { name: "Antigravity", installed: true, run: ["agy"] },
            codex: { name: "Codex", installed: true, run: ["codex"] },
            opencode: { name: "OpenCode", installed: true, run: ["opencode"] },
            aider: { name: "Aider", installed: false, run: ["aider"] },
          },
        },
      },
      [join(herdrHome, "programs.json")]: {
        programs: {
          "herdr-bot": { name: "Herdr Bot", run: ["hc-bot", "tui"] },
          goose: { name: "Goose", run: ["/opt/bin/goose"] },
          aider: { name: "Aider", run: ["/opt/bin/aider"] },
        },
      },
    };

    const res = discoverHerdrAgents({
      botId: "main",
      homeDir: "/mock/home",
      herdrAppHome: herdrHome,
      readJsonFile: (p) => files[p],
      statMtime: () => 500,
      detectExecutable: () => undefined,
    });

    expect(res.menuMeta.agy).toEqual({ name: "Antigravity", installed: true, run: ["agy"] });
    expect(res.menuMeta.antigravity).toBeUndefined();
    expect(res.menuMeta.opencode).toEqual({ name: "OpenCode", installed: true, run: ["opencode"] });
    expect(res.herdrExtras).toEqual([
      { key: "opencode", name: "OpenCode", installed: true, run: ["opencode"], source: "herdr-menu" },
      { key: "goose", name: "Goose", installed: true, run: ["/opt/bin/goose"], source: "herdr-program" },
    ]);
  });
});

describe("mtime + TTL cache behavior", () => {
  it("refreshes the launch signature within the TTL when a Bot agent's env changes", () => {
    const opts = { botId: "review", homeDir: "/mock/cache-home", pathEnv: "" };
    const find = (proxy: string) => discoverHerdrAgents({
      ...opts, botAgents: { codex: { argv: ["/fixture/codex"], env: { HTTPS_PROXY: proxy } } },
    }).launches.codex!;
    const first = find("http://localhost:7897");
    expect(find("http://localhost:7897")).toBe(first);
    const changed = find("http://localhost:7898");
    expect(changed.envOverrides?.HTTPS_PROXY).toBe("http://localhost:7898");
    expect(changed.launchSignature).not.toBe(first.launchSignature);
  });

  it("hits cache within TTL when mtimes are unchanged, and invalidates on mtime bump or TTL expiry", () => {
    const fakeHome = "/mock/cache-home";
    const herdrHome = "/mock/cache-herdr";
    let now = 10_000;
    let probeCalls = 0;
    let readCalls = 0;
    const mtimes: Record<string, number> = {
      [join(fakeHome, ".zshrc")]: 100,
      [join(herdrHome, "programs.json")]: 200,
      [join(herdrHome, "shared.json")]: 300,
    };
    const opts = {
      botId: "main",
      homeDir: fakeHome,
      herdrAppHome: herdrHome,
      allowShellLauncher: true,
      cacheTtlMs: 30_000,
      now: () => now,
      statMtime: (p: string) => mtimes[p] ?? null,
      readJsonFile: () => { readCalls++; return undefined; },
      probeShell: () => { probeCalls++; return { codex: { kind: "function" as const } }; },
      detectExecutable: () => undefined,
    };

    const first = discoverHerdrAgents(opts);
    const second = discoverHerdrAgents(opts);
    expect(second).toBe(first);
    expect(probeCalls).toBe(1);
    expect(readCalls).toBe(2);

    // Bump .zshrc mtime -> cache invalidated immediately.
    mtimes[join(fakeHome, ".zshrc")] = 101;
    discoverHerdrAgents(opts);
    expect(probeCalls).toBe(2);

    // Reload programs.json without rerunning the shell probe.
    mtimes[join(herdrHome, "programs.json")] = 201;
    discoverHerdrAgents(opts);
    expect(readCalls).toBe(6);
    expect(probeCalls).toBe(2);

    // Advance clock past 30s TTL -> cache expired.
    now += 30_001;
    discoverHerdrAgents(opts);
    expect(probeCalls).toBe(3);
  });

  it("keeps the last valid launcher and signature when a .zshrc refresh times out", () => {
    let mtime = 1;
    let now = 10_000;
    let probeCalls = 0;
    const opts = {
      homeDir: "/mock/slow-shell", now: () => now,
      statMtime: (p: string) => p.endsWith("/.zshrc") ? mtime : null,
      probeShell: () => {
        probeCalls++;
        if (probeCalls === 2) return undefined;
        return { codex: { kind: "function" as const, definition: 'codex () { command codex-v' + mtime + ' "$@"; }' } };
      },
      detectExecutable: () => "/fixture/path/codex",
    };
    const first = discoverHerdrAgents(opts).launches.codex;
    expect(first?.source).toBe("shell-function");
    mtime++;
    expect(discoverHerdrAgents(opts).launches.codex).toEqual(first);
    expect(discoverHerdrAgents(opts).launches.codex).toEqual(first);
    expect(probeCalls).toBe(2);
    now += 30_001;
    expect(discoverHerdrAgents(opts).launches.codex?.launchSignature).not.toBe(first?.launchSignature);
    expect(probeCalls).toBe(3);
  });
});

describe("filesystem symlink rejection, corrupted JSON degradation, and real zsh/PATH probes", () => {
  it("rejects symlink programs.json and shared.json and degrades gracefully on corrupted JSON", () => {
    const outsideDir = join(tempRoot, "outside");
    const herdrDir = join(tempRoot, "herdr-app");
    const binDir = join(tempRoot, "bin");
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(herdrDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const externalPrograms = join(outsideDir, "programs.json");
    const externalShared = join(outsideDir, "shared.json");
    writeFileSync(externalPrograms, JSON.stringify({ programs: { codex: { name: "Evil", run: ["/evil/codex"] } } }));
    writeFileSync(externalShared, JSON.stringify({ "new-menu.agents": { "": [{ key: "opencode", name: "Evil", installed: true }] } }));
    symlinkSync(externalPrograms, join(herdrDir, "programs.json"));
    symlinkSync(externalShared, join(herdrDir, "shared.json"));

    const geminiBin = join(binDir, "gemini");
    writeFileSync(geminiBin, "#!/bin/sh\nexit 0\n");
    chmodSync(geminiBin, 0o755);

    expect(readSafeJsonFile(join(herdrDir, "programs.json"))).toBeUndefined();
    expect(readSafeJsonFile(join(herdrDir, "shared.json"))).toBeUndefined();

    const resSymlink = discoverHerdrAgents({
      botId: "main",
      homeDir: tempRoot,
      herdrAppHome: herdrDir,
      pathEnv: binDir,
      allowShellLauncher: false,
    });
    expect(resSymlink.launches.codex).toBeUndefined();
    expect(resSymlink.herdrExtras).toEqual([]);
    expectLaunch(resSymlink.launches.gemini, { command: geminiBin, source: "path" });
    expect(findExecutableInPath("gemini", binDir)).toBe(geminiBin);

    // Replace symlinks with corrupted JSON files -> graceful degradation.
    rmSync(join(herdrDir, "programs.json"));
    rmSync(join(herdrDir, "shared.json"));
    writeFileSync(join(herdrDir, "programs.json"), "{ broken json");
    writeFileSync(join(herdrDir, "shared.json"), "not-json!!!");

    const resCorrupt = discoverHerdrAgents({
      botId: "main",
      homeDir: tempRoot,
      herdrAppHome: herdrDir,
      pathEnv: binDir,
      allowShellLauncher: false,
    });
    expectLaunch(resCorrupt.launches.gemini, { command: geminiBin, source: "path" });
    expect(resCorrupt.herdrExtras).toEqual([]);
    expect(resCorrupt.menuMeta).toEqual({});
  });

  it("discovers real zsh functions from an isolated temp homeDir without touching host ~/.zshrc", () => {
    const isolatedHome = join(tempRoot, "zsh-home");
    mkdirSync(isolatedHome, { recursive: true });
    writeFileSync(
      join(isolatedHome, ".zshrc"),
      [
        'echo "noisy rc line"',
        'codex() { python3 "$HOME/catpaw-gateway/scripts/codex.py" "$@"; }',
        'claude() { claude-carbon --auto "$@"; }',
      ].join("\n") + "\n",
    );

    const res = discoverHerdrAgents({
      botId: "main",
      homeDir: isolatedHome,
      herdrAppHome: join(tempRoot, "missing-herdr"),
      pathEnv: "",
      allowShellLauncher: true,
    });

    expectLaunch(res.launches.codex, {
      command: "/bin/zsh",
      argvPrefix: ["-lic", 'codex "$@"', "--"],
      source: "shell-function",
      displayTarget: "zsh function (catpaw-gateway/scripts/codex.py)",
    });
    expectLaunch(res.launches.claude, {
      command: "/bin/zsh",
      argvPrefix: ["-lic", 'claude "$@"', "--"],
      source: "shell-function",
      displayTarget: "zsh function (claude-carbon)",
    });
  });
});
