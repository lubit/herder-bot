import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { syncHerdrIntegration } from "../../src/core/herdr-integration.ts";

const scratch = resolve(import.meta.dir, "../../.tmp-tests");

describe("Herdr native registration", () => {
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

  it("creates the native app program and a command template with a safely quoted path", () => {
    sync();
    expect(JSON.parse(readFileSync(programs, "utf8"))).toEqual({ programs: {
      "herdr-bot": { name: "Herdr Bot", tile: "#2563eb", color: "#ffffff", match: ["hc-bot"], run: [bin, "tui"] },
    } });
    expect(readFileSync(template, "utf8")).toMatch(/^---\nname: herdr-bot\ndescription: [^\n]+\ncommand: '\/opt\/Herdr Tools\/hc-bot' tui\n---\n[\s\S]*\/help/);
    expect(readdirSync(appHome)).toEqual(["programs.json"]);
    expect(readdirSync(join(coreConfig, "templates"))).toEqual(["herdr-bot.md"]);
  });

  it("preserves existing settings and custom fields, then leaves identical files untouched", () => {
    mkdirSync(appHome);
    const before = { shells: ["xonsh"], interpreters: ["bun"], custom: { color: "blue" }, programs: {
      tool: { name: "My tool", run: ["tool", "x"], match: ["tool-alt"] },
      "herdr-bot": { name: "Old bot", icon: "my-icons/bot.svg", tint: true, run: ["old"] },
    } };
    writeFileSync(programs, JSON.stringify(before));
    chmodSync(programs, 0o640);
    sync();
    const actual = JSON.parse(readFileSync(programs, "utf8"));
    expect(actual).toEqual({ ...before, programs: { ...before.programs, "herdr-bot": {
      name: "Herdr Bot", icon: "my-icons/bot.svg", tint: true, run: [bin, "tui"], tile: "#2563eb", color: "#ffffff", match: ["hc-bot"],
    } } });
    expect(statSync(programs).mode & 0o777).toBe(0o640);
    const inodes = [statSync(programs).ino, statSync(template).ino];
    sync();
    expect([statSync(programs).ino, statSync(template).ino]).toEqual(inodes);
    sync("/usr/local/bin/hc-bot");
    expect(JSON.parse(readFileSync(programs, "utf8")).programs["herdr-bot"].run).toEqual(["/usr/local/bin/hc-bot", "tui"]);
    expect(readFileSync(template, "utf8")).toContain("/usr/local/bin/hc-bot");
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
