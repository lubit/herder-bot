import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR =
  (import.meta as ImportMeta & { readonly dir?: string }).dir ??
  dirname(fileURLToPath(import.meta.url));
const MOD_ROOT = resolve(CURRENT_DIR, "../../mod");
const MOD_DIR = join(MOD_ROOT, "bot-chat");
const SHEET_SIDE_DIR = join(MOD_ROOT, "bot-sheet-side");
const LAYOUT_PATH = join(MOD_ROOT, "layouts", "herdr-bot.json");
const HERDR_APP_BIN = join(homedir(), ".local", "bin", "herdr-app");
const CHECK_TIMEOUT_MS = 30_000;

interface LayoutNode {
  readonly id: string;
  readonly children?: readonly LayoutNode[];
  readonly content?: { readonly props?: { readonly hideSearch?: boolean } };
}

function checkMod(modDir: string) {
  // The checker can generate type declarations. Check the same files shipped by sync-mod in isolation.
  const root = mkdtempSync(join(tmpdir(), "herdr-bot-mod-check-"));
  try {
    const checkDir = join(root, basename(modDir));
    mkdirSync(checkDir);
    const files = readdirSync(modDir).filter((file) => file.endsWith(".js"));
    for (const file of [...files, "mod.json", "jsconfig.json"]) {
      copyFileSync(join(modDir, file), join(checkDir, file));
    }
    const result = spawnSync(HERDR_APP_BIN, ["check", checkDir], {
      encoding: "utf8",
      timeout: CHECK_TIMEOUT_MS,
    });
    if (result.error) throw result.error;
    expect({ status: result.status, stderr: result.stderr.trim() }).toEqual({ status: 0, stderr: "" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("GPUI Mod bot-chat E2E static check", () => {
  it("has valid mod.json sidebar/overlay configuration, modular JS files (<420 lines), and palette actions", () => {
    const raw = readFileSync(join(MOD_DIR, "mod.json"), "utf8");
    const manifest = JSON.parse(raw) as Record<string, unknown>;

    expect(manifest.place).toBe("none");
    expect(manifest.title).toBe("Bot Chat");
    expect(manifest.focusable).toBe(true);
    expect(manifest.overlay).toEqual({ width: 420, height: 620 });
    expect(Array.isArray(manifest.palette)).toBe(true);
    expect((manifest.palette as unknown[]).length).toBeGreaterThanOrEqual(1);

    for (const file of ["main.js", "sidebar-tree.js", "thread-view.js", "inspector-board.js", "cards.js"]) {
      const source = readFileSync(join(MOD_DIR, file), "utf8");
      const lines = source.split("\n").length;
      expect(lines).toBeLessThan(420);
      expect(source).not.toContain("console.log");
      expect(source).not.toContain("setTimeout");
    }
  });

  it("places Search or run above Bots and wires the command palette", () => {
    const sidebar = readFileSync(join(MOD_DIR, "sidebar-tree.js"), "utf8");
    const searchPosition = sidebar.indexOf('"Search or run"');
    expect(sidebar).toContain('"sheet-search"');
    expect(searchPosition).toBeGreaterThanOrEqual(0);
    expect(sidebar.indexOf('.child("Bots")')).toBeGreaterThan(searchPosition);
    expect(readFileSync(join(MOD_DIR, "main.js"), "utf8")).toContain('"app.palette"');
  });

  if (existsSync(LAYOUT_PATH)) {
    it("orders the sidebar as Bots, Spaces, Agents and hides the Spaces search", () => {
      const layout = JSON.parse(readFileSync(LAYOUT_PATH, "utf8")) as LayoutNode;
      const sidebar = layout.children?.find(({ id }) => id === "sidebar");
      const lists = sidebar?.children?.find(({ id }) => id === "sidebar-lists");
      expect(lists?.children?.map(({ id }) => id)).toEqual(["bots", "spaces", "agents"]);
      expect(lists?.children?.find(({ id }) => id === "spaces")?.content?.props?.hideSearch).toBe(true);
    });
  }

  it("passes herdr-app check for bot-chat with exit code 0 and zero errors", () => {
    checkMod(MOD_DIR);
  }, CHECK_TIMEOUT_MS + 1_000);

  if (existsSync(SHEET_SIDE_DIR)) {
    it("passes herdr-app check for bot-sheet-side with exit code 0 and zero errors", () => {
      checkMod(SHEET_SIDE_DIR);
    }, CHECK_TIMEOUT_MS + 1_000);
  }
});
