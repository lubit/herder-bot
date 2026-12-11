import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { syncHerdrIntegration } from "../../src/core/herdr-integration.ts";

const scratch = resolve(import.meta.dir, "../../.tmp-tests");

describe("Herdr legacy TUI registration cleanup", () => {
  let root: string;
  let appHome: string;
  let coreConfig: string;
  let programs: string;
  let template: string;
  const bin = "/opt/Herdr Tools/hc-bot";

  beforeEach(() => {
    mkdirSync(scratch, { recursive: true });
    root = mkdtempSync(join(scratch, "integration-"));
    appHome = join(root, "app");
    coreConfig = join(root, "core");
    programs = join(appHome, "programs.json");
    template = join(coreConfig, "templates", "herdr-bot.md");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    try { rmdirSync(scratch); } catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  });

  const sync = (hcBotBin = bin) => syncHerdrIntegration({ herdrAppHome: appHome, herdrCoreConfigDir: coreConfig, hcBotBin });

  it("removes the legacy TUI program and template while preserving other settings", () => {
    mkdirSync(appHome);
    mkdirSync(dirname(template), { recursive: true });
    const settings = { shells: ["xonsh"], interpreters: ["bun"], custom: { color: "blue" }, programs: {
      tool: { name: "My tool", run: ["tool", "x"], match: ["tool-alt"] },
    } };
    writeFileSync(programs, JSON.stringify({ ...settings, programs: { ...settings.programs,
      "herdr-bot": { name: "Herdr Bot", tile: "#2563eb", color: "#ffffff", match: ["hc-bot"], run: [bin, "tui"] },
    } }));
    chmodSync(programs, 0o640);
    writeFileSync(template, [
      "---", "name: herdr-bot", "description: Open the Herdr Bot terminal workspace", "command: '" + bin + "' tui", "---", "",
      "Use /board to view work, /workers to list terminals, and /help to see the available commands.", "",
    ].join("\n"));
    writeFileSync(join(dirname(template), "custom.md"), "Custom template\n");

    sync();
    expect(JSON.parse(readFileSync(programs, "utf8"))).toEqual(settings);
    expect(statSync(programs).mode & 0o777).toBe(0o640);
    expect(readdirSync(appHome)).toEqual(["programs.json"]);
    expect(readdirSync(dirname(template))).toEqual(["custom.md"]);
    expect(readFileSync(join(dirname(template), "custom.md"), "utf8")).toBe("Custom template\n");
  });

  it("leaves a custom program and template with the same identifiers untouched", () => {
    mkdirSync(appHome);
    mkdirSync(dirname(template), { recursive: true });
    const customProgram = JSON.stringify({ programs: {
      "herdr-bot": { name: "My bot", icon: "my-icons/bot.svg", tint: true, match: ["hc-bot"], run: [bin, "chat"] },
    } });
    const customTemplate = "---\nname: herdr-bot\ncommand: hc-bot chat\n---\n";
    writeFileSync(programs, customProgram);
    writeFileSync(template, customTemplate);
    const inodes = [statSync(programs).ino, statSync(template).ino];

    sync();
    sync("/usr/local/bin/hc-bot");
    expect(readFileSync(programs, "utf8")).toBe(customProgram);
    expect(readFileSync(template, "utf8")).toBe(customTemplate);
    expect([statSync(programs).ino, statSync(template).ino]).toEqual(inodes);
  });

  it("refuses invalid JSON and incompatible shapes without writing any destination", () => {
    mkdirSync(appHome);
    for (const content of ['{ "programs": ', '[]', '{"programs":null}', '{"programs":{"herdr-bot":false}}']) {
      writeFileSync(programs, content);
      expect(() => sync()).toThrow(/programs\.json/);
      expect(readFileSync(programs, "utf8")).toBe(content);
      expect(existsSync(template)).toBe(false);
    }
    expect(readdirSync(appHome)).toEqual(["programs.json"]);
  });

  it("rejects non-regular destinations and paths that cannot fit on a frontmatter line", () => {
    expect(() => sync("hc-bot\ncommand: replaced")).toThrow(/hcBotBin/);
    expect(existsSync(appHome)).toBe(false);
    mkdirSync(appHome);
    const target = join(root, "custom.json");
    writeFileSync(target, "{}");
    symlinkSync(target, programs);
    expect(() => sync()).toThrow(/programs\.json/);
    expect(readFileSync(programs, "utf8")).toBe("{}");
    expect(readFileSync(target, "utf8")).toBe("{}");
    expect(existsSync(template)).toBe(false);
  });
});
