import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const envSchema = z.object({
  HERDR_BOT_CONFIG_DIR: z.string().min(1).optional(),
  HERDR_BOT_STATE_DIR: z.string().min(1).optional(),
});

export const spacePolicySchema = z.object({
  memory: z.enum(["on", "off"]).default("on"),
  cwd: z.string().optional(),
  repo: z.string().optional(),
});
export type SpacePolicy = Readonly<z.infer<typeof spacePolicySchema>>;

const botSchema = z.object({
  model: z.object({ provider: z.string().min(1).default("claude") }).passthrough().default({}),
  spaces: z.record(spacePolicySchema).default({}),
  dlp: z.object({ secrets: z.array(z.string().min(1)).default([]) }).default({}),
}).passthrough();

export interface BotConfig {
  readonly configDir: string;
  readonly botDir: string;
  readonly memoryDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly bot: Readonly<z.infer<typeof botSchema>>;
}

export function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("Expected an owned state directory: " + directory);
  }
  if ((info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
}

function seed(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const overrides = envSchema.parse(env);
  const configDir = resolve(overrides.HERDR_BOT_CONFIG_DIR ?? join(homedir(), ".config", "herdr-core"));
  const stateDir = resolve(overrides.HERDR_BOT_STATE_DIR ?? join(homedir(), ".local", "state", "herdr-bot"));
  const botDir = join(configDir, "bots", "main");
  const memoryDir = join(configDir, "memory");
  ensurePrivateDirectory(stateDir);
  for (const directory of [botDir, memoryDir]) mkdirSync(directory, { recursive: true, mode: 0o700 });

  const toml = join(botDir, "bot.toml");
  seed(toml, '[model]\nprovider = "claude"\n\n[spaces]\n\n[dlp]\nsecrets = []\n');
  seed(join(botDir, "SOUL.md"), "# Herdr Bot\n\nPrefer verified evidence and respect the memory policy of each Space.\n");
  seed(join(botDir, "MEMORY.md"), "# Memory index\n\nThe frozen index is refreshed between sessions.\n");
  seed(join(memoryDir, "USER.md"), "# User preferences\n");
  return {
    configDir, botDir, memoryDir, stateDir,
    dbPath: join(stateDir, "botd.sqlite"), socketPath: join(stateDir, "botd.sock"),
    bot: botSchema.parse(Bun.TOML.parse(readFileSync(toml, "utf8"))),
  };
}
