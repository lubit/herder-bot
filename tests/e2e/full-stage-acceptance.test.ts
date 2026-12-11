import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const HOME = homedir();
const HERDR_APP_BIN = join(HOME, ".local", "bin", "herdr-app");
const REPO_ROOT = resolve(import.meta.dir, "../..");
const HC_BOT_BIN = resolve(REPO_ROOT, "bin", "hc-bot.ts");
const INSTALLED_MOD_DIR = join(HOME, ".config", "herdr-app", "mods", "bot-chat");

describe("Full Stage E2E Local Installation & Live Herdr Acceptance", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("verifies installed ~/.config/herdr-app/mods/bot-chat passes herdr-app check, status has zero errors, and shot produces PNG", () => {
    expect(existsSync(INSTALLED_MOD_DIR)).toBe(true);
    expect(existsSync(HC_BOT_BIN)).toBe(true);

    const checkRes = spawnSync(HERDR_APP_BIN, ["check", INSTALLED_MOD_DIR], {
      encoding: "utf8",
      timeout: 30_000,
    });
    if (checkRes.error) throw checkRes.error;
    expect(checkRes.status).toBe(0);
    expect(checkRes.stderr.trim()).toBe("");

    const statusRes = spawnSync(HERDR_APP_BIN, ["status"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    if (statusRes.error) throw statusRes.error;
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as { errors?: unknown[] };
    expect(Array.isArray(statusJson.errors)).toBe(true);
    expect(statusJson.errors).toEqual([]);

    const tmpTestsDir = join(REPO_ROOT, ".tmp-tests");
    mkdirSync(tmpTestsDir, { recursive: true });
    const shotPath = join(tmpTestsDir, "herdr-shot.png");
    cleanups.push(() => {
      if (existsSync(shotPath)) rmSync(shotPath, { force: true });
    });

    const shotRes = spawnSync(HERDR_APP_BIN, ["shot", shotPath], {
      encoding: "utf8",
      timeout: 20_000,
    });
    if (shotRes.error) throw shotRes.error;
    expect(shotRes.status).toBe(0);
    expect(existsSync(shotPath)).toBe(true);
    expect(statSync(shotPath).size).toBeGreaterThan(1000);
  }, 30_000);

  it("runs ~/.local/bin/hc-bot daemon start/status/stop, mem backfill, mcp ping, and stats in isolated temp dirs", () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-bot-full-e2e-"));
    const configDir = join(root, "config");
    const stateDir = join(root, "state");
    const fakeHome = join(root, "fake-home");
    mkdirSync(join(fakeHome, ".claude", "projects", "demo"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".claude", "projects", "demo", "session.jsonl"),
      `${JSON.stringify({ type: "user", message: { role: "user", content: "Check WAL mode" }, cwd: "/tmp/demo", timestamp: Date.now() })}\n` +
        `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Enabled WAL mode" }, timestamp: Date.now() })}\n`,
      "utf8",
    );

    const bunBinDir = dirname(process.execPath);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${bunBinDir}:${process.env.PATH ?? ""}`,
      HERDR_BOT_CONFIG_DIR: configDir,
      HERDR_BOT_STATE_DIR: stateDir,
      HERDR_BOT_MODEL: "deterministic",
    };
    const runHcBot = (args: string[], input?: string) =>
      spawnSync(HC_BOT_BIN, args, { env, input, encoding: "utf8", timeout: 15_000 });

    cleanups.push(() => {
      runHcBot(["daemon", "stop"]);
      rmSync(root, { recursive: true, force: true });
    });

    // 1) daemon start -> status -> stop
    const start = runHcBot(["daemon", "start"]);
    if (start.error) throw start.error;
    expect(start.status).toBe(0);
    expect((JSON.parse(start.stdout) as { ok: boolean }).ok).toBe(true);

    const up = runHcBot(["daemon", "status"]);
    expect(up.status).toBe(0);
    expect((JSON.parse(up.stdout) as { running: boolean }).running).toBe(true);

    const stop = runHcBot(["daemon", "stop"]);
    expect(stop.status).toBe(0);
    expect((JSON.parse(stop.stdout) as { stopped: boolean }).stopped).toBe(true);

    // 2) mem backfill --days 1 against simulated HOME
    const bf = runHcBot(["mem", "backfill", "--days", "1"]);
    expect(bf.status).toBe(0);
    const bfJson = JSON.parse(bf.stdout) as { files: number; imported: number };
    expect(bfJson.files).toBe(1);
    expect(bfJson.imported).toBeGreaterThanOrEqual(2);

    // 3) mcp stdio ping
    const mcpRes = runHcBot(["mcp"], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} })}\n`);
    expect(mcpRes.status).toBe(0);
    expect(mcpRes.stdout).toContain('"id":1');

    // 4) stats
    const statsRes = runHcBot(["stats"]);
    expect(statsRes.status).toBe(0);
    expect(typeof (JSON.parse(statsRes.stdout) as { totalRuns: number }).totalRuns).toBe("number");

    // 5) setup cleans legacy hc-bot tui registration in isolated herdr app home while keeping other programs
    const appHomeDir = join(root, "herdr-app-home");
    mkdirSync(appHomeDir, { recursive: true });
    mkdirSync(join(configDir, "templates"), { recursive: true });
    writeFileSync(
      join(appHomeDir, "programs.json"),
      JSON.stringify({
        programs: {
          "herdr-bot": { name: "Herdr Bot", match: ["hc-bot"], run: [HC_BOT_BIN, "tui"] },
          keep: { name: "Keep", match: ["keep"], run: ["keep"] },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(configDir, "templates", "herdr-bot.md"),
      [
        "---", "name: herdr-bot", "description: Open the Herdr Bot terminal workspace", `command: '${HC_BOT_BIN}' tui`, "---", "",
        "Use /board to view work, /workers to list terminals, and /help to see the available commands.", "",
      ].join("\n"),
      "utf8",
    );
    const setupRes = runHcBot(["setup", "--app-home", appHomeDir, "--bin", HC_BOT_BIN]);
    expect(setupRes.status).toBe(0);
    const setupJson = JSON.parse(setupRes.stdout) as { ok: boolean; herdr_app_home: string; core_config_dir: string };
    expect(setupJson.ok).toBe(true);
    expect(setupJson.herdr_app_home).toBe(appHomeDir);
    expect(setupJson.core_config_dir).toBe(configDir);
    const cleanedPrograms = JSON.parse(readFileSync(join(appHomeDir, "programs.json"), "utf8")) as { programs: Record<string, unknown> };
    expect(cleanedPrograms.programs["herdr-bot"]).toBeUndefined();
    expect(cleanedPrograms.programs.keep).toBeDefined();
    expect(existsSync(join(configDir, "templates", "herdr-bot.md"))).toBe(false);
  }, 30_000);
});
