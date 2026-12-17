import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { readBotFile, readBotSettings, type GatewayConfig, type ModelConfig } from "./config.ts";
import { redactText } from "./redact.ts";

// Keep the ID grammar used by existing thread sessions, including Unicode names.
export const BotIdSchema = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}$/u);
export type BotId = z.infer<typeof BotIdSchema>;

export interface BotDescriptor {
  readonly botId: BotId;
  readonly botDir: string;
  readonly name: string;
  readonly description: string;
  readonly home: string;
  readonly allowedRepos?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly canDelegateTo: readonly BotId[];
  readonly model: ModelConfig;
  readonly gateway: GatewayConfig;
}

function getBotsRoot(configDir: string): string | null {
  const root = resolve(configDir);
  const bots = join(root, "bots");
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(bots, { throwIfNoEntry: false })?.isDirectory()) return null;
  return realpathSync(bots) === join(realpathSync(root), "bots") ? bots : null;
}

function checkedDirectory(root: string, botId: BotId): string | null {
  const botDir = join(root, botId);
  if (!lstatSync(botDir, { throwIfNoEntry: false })?.isDirectory()
    || realpathSync(botDir) !== join(realpathSync(root), botId)) return null;
  return botDir;
}

export function findBotDirectory(configDir: string, botId: string): string | null {
  const id = BotIdSchema.safeParse(botId);
  if (!id.success) return null;
  const root = getBotsRoot(configDir);
  return root ? checkedDirectory(root, id.data) : null;
}

function describeBot(botDir: string, botId: BotId): BotDescriptor {
  const settings = readBotSettings(botDir, botId);
  const soul = readBotFile(join(botDir, "SOUL.md"))?.trim() ?? "";
  const [first = "", second = ""] = soul.split(/\r?\n[ \t]*\r?\n/u, 2);
  const heading = /^#{1,6}[ \t]+([^\r\n]+)/u.exec(first);
  const clean = (text: string) => redactText(text, [...settings.dlp.secrets, settings.gateway.api_key]).replace(/[\s\p{Cc}]+/gu, " ").trim();
  const name = settings.name ?? (heading?.[1]?.toLowerCase() === "soul" ? undefined : heading?.[1])
    ?? (botId === "main" ? "Herdr Bot" : botId);
  const repos = settings.allowed_repos ?? (botId === "main" ? undefined : []);
  return Object.freeze({
    botId, botDir, name: clean(name), description: clean(settings.description ?? (heading ? first.slice(heading[0].length).trim() || second : first)),
    home: resolve(botDir, settings.home ?? "."), allowedRepos: repos && Object.freeze(repos.map((path) => resolve(botDir, path))),
    allowedTools: settings.allowed_tools ?? (botId === "main" ? undefined : Object.freeze([])),
    canDelegateTo: settings.can_delegate_to ?? Object.freeze([]), model: settings.model, gateway: settings.gateway,
  });
}

export function listBots(configDir: string): readonly BotDescriptor[] {
  const root = getBotsRoot(configDir);
  if (!root) return Object.freeze([]);
  const ids = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "main" && BotIdSchema.safeParse(entry.name).success)
    .map((entry) => entry.name).sort();
  return Object.freeze(["main", ...ids].flatMap((id) => {
    const directory = checkedDirectory(root, id);
    if (!directory) return [];
    try { return [describeBot(directory, id)]; } catch { return []; }
  }));
}

export function getBot(configDir: string, botId: string): BotDescriptor | null {
  const directory = findBotDirectory(configDir, botId);
  if (!directory) return null;
  try { return describeBot(directory, botId); } catch { return null; }
}
