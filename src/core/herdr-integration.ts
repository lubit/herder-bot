import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface HerdrIntegrationOptions {
  readonly herdrAppHome: string;
  readonly herdrCoreConfigDir: string;
  readonly hcBotBin: string;
}

type ExistingFile = Readonly<{ content: string; mode: number }>;

function readExisting(path: string): ExistingFile | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error("Expected a regular file: " + path);
  return { content: readFileSync(path, "utf8"), mode: info.mode & 0o777 };
}

function object(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(field + " must be a JSON object");
  }
  return value as Readonly<Record<string, unknown>>;
}

function mergePrograms(existing: ExistingFile | undefined, hcBotBin: string): string {
  let parsed: unknown = {};
  if (existing) {
    try { parsed = JSON.parse(existing.content); }
    catch (cause) { throw new Error("Invalid programs.json; repair it before registering Herdr Bot", { cause }); }
  }
  const root = object(parsed, "programs.json");
  const programs = object(root.programs === undefined ? {} : root.programs, "programs.json programs");
  const entry = programs["herdr-bot"];
  const previous = object(entry === undefined ? {} : entry, "programs.json programs.herdr-bot");
  const bot = { ...previous, name: "Herdr Bot", tile: "#2563eb", color: "#ffffff", match: ["hc-bot"], run: [hcBotBin, "tui"] };
  if (existing && JSON.stringify(previous) === JSON.stringify(bot)) return existing.content;
  return JSON.stringify({ ...root, programs: { ...programs, "herdr-bot": bot } }, null, 2) + "\n";
}

function writeAtomic(path: string, content: string, previous: ExistingFile | undefined): void {
  if (content === previous?.content) return;
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, ".herdr-bot-" + randomUUID() + ".tmp");
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      if (previous) fchmodSync(fd, previous.mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const current = readExisting(path);
    if (current?.content !== previous?.content || current?.mode !== previous?.mode) {
      throw new Error("Configuration changed during registration: " + path);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function syncHerdrIntegration({ herdrAppHome, herdrCoreConfigDir, hcBotBin }: HerdrIntegrationOptions): void {
  if (!hcBotBin.trim() || /[\u0000-\u001f\u007f]/u.test(hcBotBin)) {
    throw new Error("hcBotBin must be a non-empty single-line executable path");
  }
  const programsPath = join(herdrAppHome, "programs.json");
  const programs = readExisting(programsPath);
  const merged = mergePrograms(programs, hcBotBin);
  const templatePath = join(herdrCoreConfigDir, "templates", "herdr-bot.md");
  const template = readExisting(templatePath);
  const command = "'" + hcBotBin.replaceAll("'", "'\\''") + "' tui";
  const document = [
    "---", "name: herdr-bot", "description: Open the Herdr Bot terminal workspace", "command: " + command, "---", "",
    "Use /board to view work, /workers to list terminals, and /help to see the available commands.", "",
  ].join("\n");

  writeAtomic(programsPath, merged, programs);
  writeAtomic(templatePath, document, template);
}
