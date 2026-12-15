import type { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { ChatEventRecord } from "./contracts.ts";

const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function terminalText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r/g, "")
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/gu, "");
}

export interface Styler {
  readonly color: boolean;
  readonly dim: (text: string) => string;
  readonly bold: (text: string) => string;
  readonly cyan: (text: string) => string;
  readonly green: (text: string) => string;
  readonly red: (text: string) => string;
  readonly yellow: (text: string) => string;
  readonly accent: (text: string) => string;
  readonly code: (text: string) => string;
}

function wrapAnsi(enabled: boolean, open: string, close = "\x1b[0m"): (text: string) => string {
  if (!enabled) return (text: string) => text;
  return (text: string) => (text ? `${open}${text}${close}` : "");
}

export function formatUserPrompt(color: boolean): string {
  return color ? "\x1b[1;33mbot> \x1b[0;93m" : "bot> ";
}

export function createStyler(color: boolean): Styler {
  return {
    color,
    dim: wrapAnsi(color, "\x1b[2m"),
    bold: wrapAnsi(color, "\x1b[1m"),
    cyan: wrapAnsi(color, "\x1b[36m"),
    green: wrapAnsi(color, "\x1b[32m"),
    red: wrapAnsi(color, "\x1b[31m"),
    yellow: wrapAnsi(color, "\x1b[33m"),
    accent: wrapAnsi(color, "\x1b[1;36m"),
    code: wrapAnsi(color, "\x1b[96m"),
  };
}

export interface Spinner {
  start(label: string, options?: { readonly resetTimer?: boolean }): void;
  update(label: string): void;
  stop(): void;
  isActive(): boolean;
}

function charDisplayWidth(codePoint: number): number {
  if (
    codePoint === 0
    || (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || (codePoint >= 0x200b && codePoint <= 0x200f)
  ) {
    return 0;
  }
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || codePoint === 0x2329 || codePoint === 0x232a
    || (codePoint >= 0x2e80 && codePoint <= 0x303e)
    || (codePoint >= 0x3041 && codePoint <= 0x33ff)
    || (codePoint >= 0x3400 && codePoint <= 0x4dbf)
    || (codePoint >= 0x4e00 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7af)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f300 && codePoint <= 0x1faff)
    || (codePoint >= 0x20000 && codePoint <= 0x3ffff)
  ) {
    return 2;
  }
  return 1;
}

export function truncateDisplayWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  let total = 0;
  for (const ch of text) total += charDisplayWidth(ch.codePointAt(0) ?? 0);
  if (total <= maxCols) return text;
  if (maxCols === 1) return "…";
  const budget = maxCols - 1;
  let width = 0;
  let out = "";
  for (const ch of text) {
    const w = charDisplayWidth(ch.codePointAt(0) ?? 0);
    if (width + w > budget) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

export function createSpinner(
  output: Writable,
  options: { readonly enabled: boolean; readonly color?: boolean; readonly intervalMs?: number },
): Spinner {
  if (!options.enabled) {
    return {
      start() {},
      update() {},
      stop() {},
      isActive: () => false,
    };
  }

  const styler = createStyler(options.color ?? true);
  const intervalMs = options.intervalMs ?? 80;
  let timer: ReturnType<typeof setInterval> | null = null;
  let frameIndex = 0;
  let startedAt = 0;
  let currentLabel = "";

  const render = () => {
    const frame = BRAILLE_FRAMES[frameIndex % BRAILLE_FRAMES.length]!;
    frameIndex += 1;
    const elapsedSec = startedAt > 0 ? Math.max(0, (Date.now() - startedAt) / 1000) : 0;
    const elapsedPlain = elapsedSec >= 0.2 ? ` ${elapsedSec.toFixed(1)}s` : "";
    const elapsed = elapsedPlain ? styler.dim(elapsedPlain) : "";
    let cleanLabel = terminalText(currentLabel);
    const cols = (output as { readonly columns?: unknown }).columns;
    if (typeof cols === "number" && Number.isFinite(cols) && cols > 10) {
      // Reserve 2 cols for frame + space, elapsed width, and 1 col right guard against terminal wrap.
      const maxLabelCols = Math.max(4, Math.floor(cols) - 3 - elapsedPlain.length);
      cleanLabel = truncateDisplayWidth(cleanLabel, maxLabelCols);
    }
    const line = `${styler.cyan(frame)} ${styler.dim(cleanLabel)}${elapsed}`;
    output.write(`\r\x1b[2K${line}`);
  };

  return {
    start(label: string, startOptions?: { readonly resetTimer?: boolean }) {
      currentLabel = label;
      if (startedAt === 0 || startOptions?.resetTimer === true) {
        startedAt = Date.now();
      }
      if (timer !== null) {
        render();
        return;
      }
      frameIndex = 0;
      render();
      timer = setInterval(render, intervalMs);
      timer.unref?.();
    },
    update(label: string) {
      currentLabel = label;
      if (timer !== null) render();
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
      output.write("\r\x1b[2K");
    },
    isActive: () => timer !== null,
  };
}

function asCleanText(value: unknown): string {
  return typeof value === "string" ? terminalText(value).trim() : "";
}

export function formatPhaseLabel(
  payload: Readonly<Record<string, unknown>>,
  fallbackProvider: string,
  fallbackModel: string,
  activeTool?: string,
): string {
  const phase = asCleanText(payload.phase);
  const provider = asCleanText(payload.provider) || terminalText(fallbackProvider).trim() || "auto";
  const rawModel = asCleanText(payload.model);
  const model = rawModel || (asCleanText(payload.provider) && asCleanText(payload.provider) !== fallbackProvider ? "" : terminalText(fallbackModel).trim());
  const engine = model ? `${provider}/${model}` : provider;
  const recalledCount = typeof payload.recalled_count === "number" && payload.recalled_count > 0 ? payload.recalled_count : 0;
  const memSuffix = recalledCount > 0 ? ` (记忆 ${recalledCount})` : "";

  if (phase === "recalling") return `检索记忆中…${memSuffix}`;
  if (phase === "starting") {
    if (payload.session_state === "cold_start") return `正在连接 ${engine}…${memSuffix}`;
    if (payload.session_state === "restarting") return `正在重启 ${engine}…${memSuffix}`;
    if (payload.session_state === "reused" || payload.session_state === "ready" || payload.session_reused === true) {
      return `正在思考 · ${engine}…${memSuffix}`;
    }
    return `等待模型回复 · ${engine}…${memSuffix}`;
  }
  if (phase === "thinking") return `正在思考 · ${engine}…${memSuffix}`;
  if (phase === "tool") {
    const toolLabel = activeTool ? `工具 ${terminalText(activeTool).trim()}` : "调用工具";
    return `${toolLabel} · ${engine}…${memSuffix}`;
  }
  return `正在生成回复 · ${engine}…${memSuffix}`;
}

export interface MarkdownStreamer {
  write(rawChunk: string): void;
  flush(): void;
  reset(): void;
}

function isAmbiguousLinePrefix(prefix: string, inCodeBlock: boolean): boolean {
  if (inCodeBlock) {
    return /^[ ]{0,3}`{0,2}$/u.test(prefix);
  }
  if (/^[ ]{1,3}$/u.test(prefix)) return true;
  if (/^[ ]{0,3}`{1,2}$/u.test(prefix)) return true;
  if (/^#{1,3}$/u.test(prefix)) return true;
  if (/^[ ]{0,4}[-*]$/u.test(prefix)) return true;
  if (/^[ ]{0,4}\d{1,3}\.?$/u.test(prefix)) return true;
  return false;
}

export function createMarkdownStreamer(output: Writable, options: { readonly color: boolean }): MarkdownStreamer {
  type RunStyle = "plain" | "dim" | "bold" | "cyan" | "accent" | "code";
  const styler = createStyler(options.color);
  let inCodeBlock = false;
  let atLineStart = true;
  let prefixBuf = "";
  let lineKind: "normal" | "fence" | "heading" = "normal";
  let inlineMode: "plain" | "code" | "bold" = "plain";
  let pendingStar = false;
  let runStyle: RunStyle = "plain";
  let runText = "";

  const drainRun = () => {
    if (!runText) return;
    const text = runText;
    runText = "";
    if (runStyle === "plain") output.write(text);
    else output.write(styler[runStyle](text));
  };

  const emitStyled = (style: RunStyle, segment: string) => {
    if (!segment) return;
    if (runText && runStyle !== style) drainRun();
    runStyle = style;
    runText += segment;
  };

  const emitNewline = () => {
    drainRun();
    output.write("\n");
  };

  const emitInlineSegment = (segment: string) => {
    if (!segment) return;
    if (inlineMode === "code") emitStyled("code", segment);
    else if (inlineMode === "bold") emitStyled("bold", segment);
    else emitStyled("plain", segment);
  };

  const feedInlineChar = (ch: string) => {
    if (ch === "\n") {
      if (pendingStar) {
        emitInlineSegment("*");
        pendingStar = false;
      }
      inlineMode = "plain";
      lineKind = "normal";
      atLineStart = true;
      emitNewline();
      return;
    }
    if (inlineMode === "code") {
      if (ch === "`") {
        emitStyled("dim", "`");
        inlineMode = "plain";
      } else {
        emitStyled("code", ch);
      }
      return;
    }
    if (pendingStar) {
      pendingStar = false;
      if (ch === "*") {
        emitStyled("dim", "**");
        inlineMode = inlineMode === "bold" ? "plain" : "bold";
        return;
      }
      emitInlineSegment("*");
    }
    if (ch === "*") {
      pendingStar = true;
      return;
    }
    if (ch === "`" && inlineMode === "plain") {
      emitStyled("dim", "`");
      inlineMode = "code";
      return;
    }
    emitInlineSegment(ch);
  };

  const feedChar = (ch: string) => {
    if (atLineStart) {
      const nextPrefix = prefixBuf + ch;
      if (inCodeBlock) {
        if (/^[ ]{0,3}`{3}$/u.test(nextPrefix)) {
          prefixBuf = "";
          atLineStart = false;
          inCodeBlock = false;
          lineKind = "fence";
          emitStyled("dim", nextPrefix);
          return;
        }
        if (ch !== "\n" && isAmbiguousLinePrefix(nextPrefix, true)) {
          prefixBuf = nextPrefix;
          return;
        }
        prefixBuf = "";
        atLineStart = false;
        if (nextPrefix.endsWith("\n")) {
          const body = nextPrefix.slice(0, -1);
          if (body) emitStyled("code", body);
          emitNewline();
          atLineStart = true;
        } else {
          emitStyled("code", nextPrefix);
        }
        return;
      }

      if (/^[ ]{0,3}`{3}$/u.test(nextPrefix)) {
        prefixBuf = "";
        atLineStart = false;
        inCodeBlock = true;
        lineKind = "fence";
        emitStyled("dim", nextPrefix);
        return;
      }
      if (/^#{1,3}[ \t]$/u.test(nextPrefix)) {
        prefixBuf = "";
        atLineStart = false;
        lineKind = "heading";
        emitStyled("accent", nextPrefix);
        return;
      }
      const listMatch = /^([ ]{0,4})([-*]|\d{1,3}\.) $/u.exec(nextPrefix);
      if (listMatch) {
        prefixBuf = "";
        atLineStart = false;
        lineKind = "normal";
        emitStyled("plain", listMatch[1]!);
        emitStyled("cyan", listMatch[2]!);
        emitStyled("plain", " ");
        return;
      }
      if (ch !== "\n" && isAmbiguousLinePrefix(nextPrefix, false)) {
        prefixBuf = nextPrefix;
        return;
      }
      prefixBuf = "";
      atLineStart = false;
      lineKind = "normal";
      for (const c of nextPrefix) feedInlineChar(c);
      return;
    }

    if (lineKind === "fence") {
      if (ch === "\n") {
        lineKind = "normal";
        atLineStart = true;
        emitNewline();
      } else {
        emitStyled("dim", ch);
      }
      return;
    }

    if (lineKind === "heading") {
      if (ch === "\n") {
        lineKind = "normal";
        atLineStart = true;
        emitNewline();
      } else {
        emitStyled("accent", ch);
      }
      return;
    }

    if (inCodeBlock) {
      if (ch === "\n") {
        atLineStart = true;
        emitNewline();
      } else {
        emitStyled("code", ch);
      }
      return;
    }

    feedInlineChar(ch);
  };

  return {
    write(rawChunk: string) {
      const clean = terminalText(rawChunk);
      if (!clean) return;
      if (!options.color) {
        output.write(clean);
        return;
      }
      for (const ch of clean) feedChar(ch);
      drainRun();
    },
    flush() {
      if (!options.color) return;
      const hadUnclosedStyle = inCodeBlock || lineKind !== "normal" || inlineMode !== "plain";
      if (prefixBuf) {
        const pending = prefixBuf;
        prefixBuf = "";
        atLineStart = false;
        if (inCodeBlock) emitStyled("code", pending);
        else for (const c of pending) feedInlineChar(c);
      }
      if (pendingStar) {
        pendingStar = false;
        emitInlineSegment("*");
      }
      drainRun();
      if (hadUnclosedStyle || inlineMode !== "plain") {
        output.write("\x1b[0m");
      }
      inCodeBlock = false;
      atLineStart = true;
      lineKind = "normal";
      inlineMode = "plain";
    },
    reset() {
      inCodeBlock = false;
      atLineStart = true;
      prefixBuf = "";
      lineKind = "normal";
      inlineMode = "plain";
      pendingStar = false;
      runStyle = "plain";
      runText = "";
    },
  };
}

export function formatToolEvent(payload: Readonly<Record<string, unknown>>, styler: Styler): string {
  const tool = asCleanText(payload.tool) || "tool";
  const summary = asCleanText(payload.summary);
  const detail = asCleanText(payload.detail);
  const state = asCleanText(payload.state);

  if (state === "error") {
    const errText = detail || summary;
    return styler.red(`  ✗ ${tool}${errText ? `: ${errText}` : ""}`);
  }
  if (state === "done") {
    return `${styler.green(`  ✓ ${tool}`)}${summary ? styler.dim(` · ${summary}`) : ""}`;
  }
  return `${styler.cyan(`  ▸ ${tool}`)}${summary ? ` ${styler.dim(summary)}` : ""}`;
}

export function formatTurnFooter(payload: Readonly<Record<string, unknown>>, styler: Styler): string {
  const parts: string[] = [];
  const provider = asCleanText(payload.provider);
  const model = asCleanText(payload.model);
  if (provider) parts.push(provider);
  if (model) parts.push(model);
  if (typeof payload.thinking_ms === "number" && Number.isFinite(payload.thinking_ms) && payload.thinking_ms >= 500) {
    parts.push(`思考 ${(payload.thinking_ms / 1000).toFixed(1)}s`);
  }
  if (typeof payload.duration_ms === "number" && Number.isFinite(payload.duration_ms) && payload.duration_ms >= 0) {
    parts.push(`${(payload.duration_ms / 1000).toFixed(1)}s`);
  }
  if (typeof payload.recalled_count === "number" && payload.recalled_count > 0) {
    parts.push(`记忆 ${payload.recalled_count}`);
  }
  return parts.length > 0 ? styler.dim(`[${parts.join(" · ")}]`) : "";
}

function truncateClean(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function formatAsyncNotice(
  event: Pick<ChatEventRecord, "kind" | "payload">,
  styler: Styler,
): string {
  const { kind, payload } = event;
  if (kind === "system_notice") {
    const text = asCleanText(payload.text) || asCleanText(payload.message) || "system event";
    return `${styler.cyan("[notice]")} ${text}`;
  }
  if (kind === "worker_card") {
    const title = asCleanText(payload.title) || asCleanText(payload.work_id) || "Worker";
    const status = asCleanText(payload.status) || "working";
    const repo = asCleanText(payload.repo) || asCleanText(payload.repo_slug);
    const terminalId = asCleanText(payload.terminal_id) || asCleanText(payload.terminal);
    const rawSummary = asCleanText(payload.summary) || asCleanText(payload.text);
    const summary = rawSummary ? truncateClean(rawSummary.replace(/\s+/gu, " "), 160) : "";
    const meta = [title, status, ...(repo ? [repo] : []), ...(terminalId ? [terminalId] : [])].join(" · ");
    return `${styler.yellow("[worker]")} ${meta}${summary ? ` — ${styler.dim(summary)}` : ""}`;
  }
  return "";
}
