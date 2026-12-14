import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR =
  (import.meta as ImportMeta & { readonly dir?: string }).dir ??
  dirname(fileURLToPath(import.meta.url));
const MOD_ROOT = resolve(CURRENT_DIR, "../../mod");
const MOD_DIR = join(MOD_ROOT, "bot-chat");
const SHEET_SIDE_DIR = join(MOD_ROOT, "bot-sheet-side");
const DOCK_BADGE_DIR = join(MOD_ROOT, "herdr-dock-badge");
const LAYOUT_PATH = join(MOD_ROOT, "layouts", "herdr-bot.json");
const SYNC_MOD = resolve(MOD_ROOT, "../scripts/sync-mod.sh");
const HERDR_APP_BIN = join(homedir(), ".local", "bin", "herdr-app");
const CHECK_TIMEOUT_MS = 30_000;

interface LayoutNode {
  readonly id: string;
  readonly type?: string;
  readonly active?: string;
  readonly children?: readonly LayoutNode[];
  readonly content?: {
    readonly mod?: string;
    readonly tab?: string;
    readonly terminal?: string;
    readonly props?: { readonly hideSearch?: boolean; readonly role?: string; readonly bare?: boolean };
  };
}

function findLayoutNode(node: LayoutNode | undefined, id: string): LayoutNode | undefined {
  if (!node) return undefined;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return undefined;
}

function checkMod(modDir: string, overrideRole?: string) {
  const root = mkdtempSync(join(tmpdir(), "herdr-bot-mod-check-"));
  try {
    const checkDir = join(root, basename(modDir));
    mkdirSync(checkDir);
    const files = readdirSync(modDir).filter((file) => file.endsWith(".js") || file === "mod.json" || file === "jsconfig.json");
    for (const file of files) {
      copyFileSync(join(modDir, file), join(checkDir, file));
    }
    if (overrideRole) {
      const origMain = readFileSync(join(checkDir, "main.js"), "utf8");
      writeFileSync(
        join(checkDir, "main.js"),
        origMain.replace("const opts = props() ?? {};", `const opts = { ...(props() ?? {}), role: ${JSON.stringify(overrideRole)} };`),
        "utf8",
      );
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

describe("GPUI Mod bot-chat & TUI-First Layout E2E static check", () => {
  it("has valid mod.json configuration, modular JS files (<420 lines), and removes legacy chat/TUI files", () => {
    const raw = readFileSync(join(MOD_DIR, "mod.json"), "utf8");
    const manifest = JSON.parse(raw) as Record<string, unknown>;

    expect(manifest.place).toBe("none");
    expect(manifest.title).toBe("Bot Chat");
    expect(manifest.focusable).toBe(true);
    expect(manifest.overlay).toEqual({ width: 420, height: 620 });
    expect(Array.isArray(manifest.palette)).toBe(true);
    expect((manifest.palette as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((manifest.palette as Array<{ command?: string }>).some((item) => item.command === "bot-chat.close_thread")).toBe(true);

    const jsFiles = readdirSync(MOD_DIR).filter((file) => file.endsWith(".js")).sort();
    expect(jsFiles).toEqual(
      ["bot-tabs.js", "cards.js", "inspector-board.js", "launcher-view.js", "main.js", "sidebar-tree.js", "workspace-state.js"],
    );
    expect(jsFiles).not.toContain("thread-view.js");
    expect(jsFiles).not.toContain("message-row.js");

    for (const file of jsFiles) {
      const source = readFileSync(join(MOD_DIR, file), "utf8");
      const lines = source.split("\n").length;
      expect(lines).toBeLessThan(420);
      expect(source).not.toContain("console.log");
      expect(source).not.toContain("setTimeout");
      expect(source).not.toContain("hc-bot tui");
      expect(source).not.toContain("openInTerminal");
      expect(source).not.toContain("bot-tree-cli-");
    }
  });

  it("places Search or run above Bots, wires palette, and guards layout.set against thrashing", () => {
    const sidebar = readFileSync(join(MOD_DIR, "sidebar-tree.js"), "utf8");
    const searchPosition = sidebar.indexOf('"Search or run"');
    expect(sidebar).toContain('"sheet-search"');
    expect(searchPosition).toBeGreaterThanOrEqual(0);
    expect(sidebar.indexOf('.child("Bots")')).toBeGreaterThan(searchPosition);
    expect(sidebar).toContain("bot-thread-close-");
    expect(sidebar).toContain(".on_hover(");
    expect(sidebar).toContain('.on_mouse_down("right"');
    expect(sidebar).toContain("readClosedChatsMap");
    expect(sidebar).toContain("mods/pane/close.svg");

    const tabsSrc = readFileSync(join(MOD_DIR, "bot-tabs.js"), "utf8");
    expect(tabsSrc).toContain("bot-tab-close-");
    expect(tabsSrc).toContain('.on_mouse_down("middle"');
    expect(tabsSrc).toContain('.on_mouse_down("right"');
    expect(tabsSrc).toContain("mods/pane/close.svg");
    expect(tabsSrc).not.toContain('openChats.length > 1 || chat.chatId !== "default"');

    const mainSrc = readFileSync(join(MOD_DIR, "main.js"), "utf8");
    expect(mainSrc).toContain('"app.palette"');
    expect(mainSrc).not.toContain("layout.set");
    expect(mainSrc).not.toContain("selectedProvider");
    expect(mainSrc).not.toContain("selectedModel");
    expect(mainSrc).toContain("readSharedModelConfig");
    expect(mainSrc).toContain("writeSharedModelConfig");
    expect(mainSrc).toContain('"close_thread"');
    expect(mainSrc).toContain('"menu_action"');
    expect(mainSrc).toContain('cmd === "refresh_board"');
    expect(mainSrc).not.toContain('cmd === "refresh_board" && this.role !== "tabs"');
    expect(mainSrc).toContain("renderThreadContextMenu");
    expect(mainSrc).toContain("dispatchThreadMenuAction");
    expect(mainSrc).toContain("readThreadOpSeq");

    const wsSrc = readFileSync(join(MOD_DIR, "workspace-state.js"), "utf8");
    expect(wsSrc).toContain("/v1/threads/open");
    expect(wsSrc).toContain("/v1/threads/stop");
    expect(wsSrc).toContain("/v1/threads/close");
    expect(wsSrc).toContain("/v1/projects/sync");
    expect(wsSrc).toContain("bot.model_config");
    expect(wsSrc).toContain("bot.provider_models");
    expect(wsSrc).toContain("bot.closed_chats");
    expect(wsSrc).toContain("bot.menu_action");
    expect(wsSrc).toContain("opSeq");
    expect(wsSrc).toContain("existing.content?.terminal !== addr");
    expect(wsSrc).toContain('run("pane.focus", { terminal: addr })');

    const cardsSrc = readFileSync(join(MOD_DIR, "cards.js"), "utf8");
    expect(cardsSrc).toContain("isHomeChatId");
    expect(cardsSrc).toContain("buildThreadMenuItems");
    expect(cardsSrc).toContain("renderThreadContextMenu");

    const launcherSrc = readFileSync(join(MOD_DIR, "launcher-view.js"), "utf8");
    expect(launcherSrc).toContain("pickDefaultModelForProvider");
    expect(launcherSrc).not.toContain('onSelectProviderModel(p.id, "", cx)');

    const inspSrc = readFileSync(join(MOD_DIR, "inspector-board.js"), "utf8");
    expect(inspSrc).toContain('"insp-tab-soul"');
  });

  if (existsSync(SHEET_SIDE_DIR)) {
    it("updates bot-sheet-side spaces and agents to recognize bot-term and bot-launcher modes", () => {
      const spacesSrc = readFileSync(join(SHEET_SIDE_DIR, "spaces.js"), "utf8");
      const agentsSrc = readFileSync(join(SHEET_SIDE_DIR, "agents.js"), "utf8");
      expect(spacesSrc).toContain('"bot-term"');
      expect(spacesSrc).toContain('"bot-launcher"');
      expect(agentsSrc).toContain('"bot-term"');
      expect(agentsSrc).toContain('"bot-launcher"');
    });
  }

  if (existsSync(LAYOUT_PATH)) {
    it("orders the sidebar as Bots, Spaces, Agents and hides the Spaces search", () => {
      const layout = JSON.parse(readFileSync(LAYOUT_PATH, "utf8")) as LayoutNode;
      const sidebar = layout.children?.find(({ id }) => id === "sidebar");
      const lists = sidebar?.children?.find(({ id }) => id === "sidebar-lists");
      expect(lists?.children?.map(({ id }) => id)).toEqual(["bots", "spaces", "agents"]);
      expect(lists?.children?.find(({ id }) => id === "spaces")?.content?.props?.hideSearch).toBe(true);
    });

    it("configures work-top & main-stack (main + bot-launcher) while preserving sheet/main/panel IDs", () => {
      const layout = JSON.parse(readFileSync(LAYOUT_PATH, "utf8")) as LayoutNode;
      const workTop = findLayoutNode(layout, "work-top");
      expect(workTop?.type).toBe("stack");
      expect(workTop?.active).toBe("tabs");
      expect(workTop?.children?.map(({ id }) => id)).toEqual(["tabs", "bot-tabs"]);
      expect(workTop?.children?.find(({ id }) => id === "tabs")?.content?.mod).toBe("sheet-tabs");
      expect(workTop?.children?.find(({ id }) => id === "bot-tabs")?.content).toEqual({
        mod: "bot-chat",
        props: { role: "tabs" },
      });

      const sheet = findLayoutNode(layout, "sheet");
      expect(sheet?.children?.map(({ id }) => id)).toEqual(["main-stack", "panel"]);

      const mainStack = findLayoutNode(layout, "main-stack");
      expect(mainStack?.type).toBe("stack");
      expect(mainStack?.active).toBe("main");
      expect(mainStack?.children?.map(({ id }) => id)).toEqual(["main", "bot-launcher"]);
      expect(findLayoutNode(layout, "main")?.content?.tab).toBe("active");
      expect(findLayoutNode(layout, "bot-launcher")?.content).toEqual({
        mod: "bot-chat",
        props: { role: "launcher" },
      });
      expect(findLayoutNode(layout, "bot-main")).toBeUndefined();
      expect(findLayoutNode(layout, "panel")?.id).toBe("panel");
      expect(findLayoutNode(layout, "bot-inspector")?.content?.props?.role).toBe("inspector");
    });
  }

  it("passes herdr-app check for bot-chat across all 5 roles (launcher, sidebar, tabs, inspector, menu)", () => {
    checkMod(MOD_DIR);
    checkMod(MOD_DIR, "sidebar");
    checkMod(MOD_DIR, "tabs");
    checkMod(MOD_DIR, "inspector");
    checkMod(MOD_DIR, "menu");
  }, CHECK_TIMEOUT_MS * 2);

  if (existsSync(SHEET_SIDE_DIR)) {
    it("passes herdr-app check for bot-sheet-side with exit code 0 and zero errors", () => {
      checkMod(SHEET_SIDE_DIR);
    }, CHECK_TIMEOUT_MS + 1_000);
  }
});

describe("Herdr Dock Badge mod", () => {
  it("uses the bottom spacer in the bundled Bot layout", () => {
    const layout = JSON.parse(readFileSync(LAYOUT_PATH, "utf8")) as LayoutNode;
    const work = layout.children?.find(({ id }) => id === "work");
    expect(work?.children?.find(({ id }) => id === "work-bottom")?.content?.mod).toBe("herdr-dock-badge");
  });

  it("installs only the badge and mounts it without replacing a customized Bot layout", () => {
    const appHome = mkdtempSync(join(tmpdir(), "herdr-dock-badge-"));
    try {
      mkdirSync(join(appHome, "layouts"));
      const path = join(appHome, "layouts", "herdr-bot.json");
      const tabs = { id: "custom-tabs", type: "stack", active: "bot-tabs" };
      const spacer = { id: "work-bottom", type: "row", children: [], size: { px: 12 } };
      const layout = { id: "root", type: "row", children: [{ id: "work", type: "column", children: [tabs, spacer] }] };
      writeFileSync(path, JSON.stringify(layout));

      const install = () => {
        const result = spawnSync("bash", [SYNC_MOD, "--dock-badge"], {
          env: { ...process.env, HERDR_APP_HOME: appHome },
          encoding: "utf8",
          timeout: CHECK_TIMEOUT_MS,
        });
        if (result.error) throw result.error;
        expect({ status: result.status, stderr: result.stderr.trim() }).toEqual({ status: 0, stderr: "" });
      };

      install();
      const modsPath = join(appHome, "mods");
      expect(readdirSync(modsPath)).toEqual(["herdr-dock-badge"]);
      for (const file of ["main.js", "mod.json"]) {
        expect(readFileSync(join(modsPath, "herdr-dock-badge", file), "utf8")).toBe(readFileSync(join(DOCK_BADGE_DIR, file), "utf8"));
      }
      const mounted = JSON.parse(readFileSync(path, "utf8"));
      expect(mounted).toEqual({
        ...layout,
        children: [{ id: "work", type: "column", children: [tabs, {
          id: spacer.id, type: "block", content: { mod: "herdr-dock-badge" }, size: spacer.size,
        }] }],
      });

      const inode = statSync(path).ino;
      install();
      expect(statSync(path).ino).toBe(inode);
    } finally {
      rmSync(appHome, { recursive: true, force: true });
    }
  });

  it("passes herdr-app check for herdr-dock-badge with exit code 0 and zero errors", () => {
    checkMod(DOCK_BADGE_DIR);
  }, CHECK_TIMEOUT_MS + 1_000);
});
