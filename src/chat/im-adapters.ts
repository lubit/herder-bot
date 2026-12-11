import { randomUUID } from "node:crypto";
import { z } from "zod";
import { redactText } from "../core/redact.ts";
import type { ChannelAdapter, InboundHub, OutboundEnvelope } from "./channel.ts";

export type EgressLevel = "L1" | "L2";

export interface ImSocketConnection {
  send(raw: string): Promise<void>;
  close(): Promise<void>;
}

export interface ImSocketTransport {
  connect(
    url: string,
    handlers: {
      readonly onFrame: (raw: string) => void;
      readonly onClose?: () => void;
    },
  ): Promise<ImSocketConnection>;
}

/**
 * Default outbound-only WebSocket client transport (zero public listening ports).
 */
export class OutboundWebSocketTransport implements ImSocketTransport {
  connect(
    url: string,
    handlers: { readonly onFrame: (raw: string) => void; readonly onClose?: () => void },
  ): Promise<ImSocketConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("message", (ev) => {
        handlers.onFrame(typeof ev.data === "string" ? ev.data : String(ev.data));
      });
      ws.addEventListener("close", () => handlers.onClose?.());
      ws.addEventListener("error", (err) => reject(err));
      ws.addEventListener("open", () => {
        resolve({
          send: async (raw: string) => {
            ws.send(raw);
          },
          close: async () => {
            ws.close();
          },
        });
      });
    });
  }
}

export interface NotifyScheduleResult {
  readonly ticketId: string;
  readonly done: Promise<{ readonly sent: boolean; readonly canceledReason?: string }>;
}

interface PendingNotification {
  readonly ticketId: string;
  readonly chatId: string;
  readonly seq: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (outcome: { readonly sent: boolean; readonly canceledReason?: string }) => void;
}

/**
 * Outbound notify-drain-gate: buffers mobile IM notifications for `graceMs` (default 15s).
 * If the user views the message in Herdr (`markSeenInHerdr`) before expiry, delivery is canceled.
 */
export class OutboundNotifyGate {
  private readonly graceMs: number;
  private readonly seenSeqByChat = new Map<string, number>();
  private readonly pending = new Map<string, PendingNotification>();

  constructor(options?: { readonly graceMs?: number }) {
    this.graceMs = options?.graceMs ?? 15_000;
  }

  schedule(
    chatId: string,
    seq: number,
    deliverFn: () => Promise<void> | void,
  ): NotifyScheduleResult {
    const ticketId = `ntf_${randomUUID()}`;
    const alreadySeen = this.seenSeqByChat.get(chatId) ?? 0;
    if (seq <= alreadySeen) {
      return {
        ticketId,
        done: Promise.resolve({ sent: false, canceledReason: "already_seen_in_herdr" }),
      };
    }

    const done = new Promise<{ readonly sent: boolean; readonly canceledReason?: string }>((resolve) => {
      const timer = setTimeout(async () => {
        this.pending.delete(ticketId);
        const currentSeen = this.seenSeqByChat.get(chatId) ?? 0;
        if (seq <= currentSeen) {
          resolve({ sent: false, canceledReason: "seen_in_herdr" });
          return;
        }
        try {
          await deliverFn();
          resolve({ sent: true });
        } catch {
          resolve({ sent: false, canceledReason: "delivery_failed" });
        }
      }, this.graceMs);

      this.pending.set(ticketId, { ticketId, chatId, seq, timer, resolve });
    });

    return { ticketId, done };
  }

  markSeenInHerdr(chatId: string, upToSeq: number): number {
    const prev = this.seenSeqByChat.get(chatId) ?? 0;
    if (upToSeq > prev) {
      this.seenSeqByChat.set(chatId, upToSeq);
    }
    let canceled = 0;
    for (const [id, item] of this.pending.entries()) {
      if (item.chatId === chatId && item.seq <= upToSeq) {
        clearTimeout(item.timer);
        this.pending.delete(id);
        item.resolve({ sent: false, canceledReason: "seen_in_herdr" });
        canceled += 1;
      }
    }
    return canceled;
  }

  dispose(): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.resolve({ sent: false, canceledReason: "disposed" });
    }
    this.pending.clear();
  }
}

export interface EgressFormatOptions {
  readonly egressLevel: EgressLevel;
  readonly secrets?: readonly string[];
  readonly repoSlug?: string | null;
}

/**
 * Formats an outbound event according to L1 (zero-body metadata) or L2 (DLP-redacted body).
 * Only terminal turns and actionable cards are delivered to IM.
 */
export function formatEgressPayload(
  envelope: OutboundEnvelope,
  options: EgressFormatOptions,
): string | null {
  const { event } = envelope;
  if (event.kind === "delta" || event.kind === "thinking_delta" || event.kind === "user_msg"
    || event.kind === "turn_status" || event.kind === "board_item_updated") {
    return null;
  }

  const secrets = options.secrets ?? [];
  const p = event.payload;
  const repoTag = options.repoSlug ? ` repo=${redactText(options.repoSlug, secrets)}` : "";

  if (options.egressLevel === "L1") {
    if (event.kind === "turn_done") {
      const status = typeof p.status === "string" ? p.status : "done";
      return `[Herdr Bot · L1] status=${status} chat=${event.chat_id} seq=${event.seq}${repoTag}`;
    }
    if (event.kind === "worker_card") {
      const status = typeof p.status === "string" ? p.status : "working";
      return `[Herdr Bot · L1] worker_update status=${status} seq=${event.seq}${repoTag}`;
    }
    return `[Herdr Bot · L1] proposal_ready seq=${event.seq}${repoTag}`;
  }

  // L2: redacted body mode
  if (event.kind === "turn_done") {
    const rawBody = typeof p.reply_md === "string"
      ? p.reply_md
      : typeof p.error === "string"
        ? `Error: ${p.error}`
        : `Turn ${String(p.status ?? "done")}`;
    return redactText(rawBody, secrets);
  }
  if (event.kind === "worker_card") {
    const title = typeof p.title === "string" ? p.title : "Worker update";
    const summary = typeof p.summary === "string" ? `\n${p.summary}` : "";
    return redactText(`[Worker · ${String(p.status ?? "working")}] ${title}${summary}`, secrets);
  }
  const slug = typeof p.skill_slug === "string" ? p.skill_slug : "skill";
  const summary = typeof p.summary === "string" ? `\n${p.summary}` : "";
  return redactText(`[Proposal · ${slug}]${summary}`, secrets);
}

export interface BlockedInboundRecord {
  readonly channel: string;
  readonly senderId: string;
  readonly externalEventId: string;
  readonly reason: "not_in_allowlist";
  readonly at: number;
}

export interface BaseImAdapterOptions {
  readonly endpointUrl: string;
  readonly allowedUserIds: readonly string[];
  readonly egressLevel?: EgressLevel;
  readonly secrets?: readonly string[];
  readonly graceMs?: number;
  readonly transport?: ImSocketTransport;
  readonly maxDedupEntries?: number;
}

interface ParsedInboundImEvent {
  readonly externalEventId: string;
  readonly senderId: string;
  readonly externalThreadId: string;
  readonly text: string;
  readonly repoSlug?: string;
  readonly spaceId?: string;
  readonly ackFrame?: Record<string, unknown>;
}

abstract class BaseOutboundImAdapter implements ChannelAdapter {
  abstract readonly id: string;
  protected readonly endpointUrl: string;
  protected readonly allowedUsers: ReadonlySet<string>;
  protected readonly egressLevel: EgressLevel;
  protected readonly secrets: readonly string[];
  protected readonly transport: ImSocketTransport;
  protected readonly gate: OutboundNotifyGate;
  protected readonly maxDedupEntries: number;

  protected hub: InboundHub | null = null;
  protected connection: ImSocketConnection | null = null;
  private readonly seenEvents = new Set<string>();
  private readonly threadByChat = new Map<string, { readonly threadId: string; readonly repoSlug?: string }>();
  private readonly blocked: BlockedInboundRecord[] = [];

  constructor(options: BaseImAdapterOptions) {
    this.endpointUrl = options.endpointUrl;
    this.allowedUsers = new Set(options.allowedUserIds);
    this.egressLevel = options.egressLevel ?? "L1";
    this.secrets = options.secrets ?? [];
    this.transport = options.transport ?? new OutboundWebSocketTransport();
    this.gate = new OutboundNotifyGate({ graceMs: options.graceMs });
    this.maxDedupEntries = options.maxDedupEntries ?? 2000;
  }

  get blockedEvents(): readonly BlockedInboundRecord[] {
    return [...this.blocked];
  }

  markSeenInHerdr(chatId: string, upToSeq: number): number {
    return this.gate.markSeenInHerdr(chatId, upToSeq);
  }

  async start(hub: InboundHub): Promise<void> {
    this.hub = hub;
    this.connection = await this.transport.connect(this.endpointUrl, {
      onFrame: (raw) => void this.handleInboundRaw(raw),
      onClose: () => {
        this.connection = null;
      },
    });
  }

  async stop(): Promise<void> {
    this.gate.dispose();
    const conn = this.connection;
    this.connection = null;
    if (conn) {
      await conn.close();
    }
    this.hub = null;
  }

  protected abstract parseInboundFrame(raw: string): ParsedInboundImEvent | null;
  protected abstract buildOutboundFrame(
    threadId: string,
    text: string,
    envelope: OutboundEnvelope,
  ): Record<string, unknown>;

  private rememberEvent(eventId: string): boolean {
    if (this.seenEvents.has(eventId)) return false;
    this.seenEvents.add(eventId);
    if (this.seenEvents.size > this.maxDedupEntries) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest !== undefined) this.seenEvents.delete(oldest);
    }
    return true;
  }

  private async handleInboundRaw(raw: string): Promise<void> {
    const parsed = this.parseInboundFrame(raw);
    if (!parsed) return;

    if (parsed.ackFrame && this.connection) {
      await this.connection.send(JSON.stringify(parsed.ackFrame));
    }

    if (!this.allowedUsers.has(parsed.senderId)) {
      this.blocked.push({
        channel: this.id,
        senderId: parsed.senderId,
        externalEventId: parsed.externalEventId,
        reason: "not_in_allowlist",
        at: Date.now(),
      });
      if (this.blocked.length > 200) this.blocked.splice(0, this.blocked.length - 200);
      return;
    }

    if (!this.rememberEvent(parsed.externalEventId)) {
      return;
    }

    if (!this.hub) return;
    const chatId = `${this.id}:${parsed.externalThreadId}`;
    this.threadByChat.set(chatId, { threadId: parsed.externalThreadId, repoSlug: parsed.repoSlug });

    await this.hub.publishInbound({
      channel: this.id,
      chat_id: chatId,
      external_thread_id: parsed.externalThreadId,
      client_msg_id: parsed.externalEventId,
      text: parsed.text,
      scope_repo: parsed.repoSlug,
      scope_space_id: parsed.spaceId,
    });
  }

  async deliver(envelope: OutboundEnvelope): Promise<{ receiptId: string }> {
    const meta = this.threadByChat.get(envelope.chat_id);
    const formatted = formatEgressPayload(envelope, {
      egressLevel: this.egressLevel,
      secrets: this.secrets,
      repoSlug: meta?.repoSlug ?? null,
    });
    const receiptId = `${this.id}_rcpt_${randomUUID()}`;
    if (formatted === null) {
      return { receiptId };
    }

    const threadId = meta?.threadId ?? envelope.chat_id.replace(`${this.id}:`, "");
    const frame = this.buildOutboundFrame(threadId, formatted, envelope);
    this.gate.schedule(envelope.chat_id, envelope.event.seq, async () => {
      if (!this.connection) return;
      await this.connection.send(JSON.stringify(frame));
    });
    return { receiptId };
  }
}

const FeishuInboundSchema = z.object({
  event_id: z.string().min(1).max(256),
  sender_id: z.string().min(1).max(256),
  thread_id: z.string().min(1).max(256),
  text: z.string().min(1).max(64_000),
  repo_slug: z.string().max(256).optional(),
  space_id: z.string().max(256).optional(),
});

export class FeishuAdapter extends BaseOutboundImAdapter {
  readonly id = "feishu";

  protected parseInboundFrame(raw: string): ParsedInboundImEvent | null {
    try {
      const parsed = FeishuInboundSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return null;
      return {
        externalEventId: parsed.data.event_id,
        senderId: parsed.data.sender_id,
        externalThreadId: parsed.data.thread_id,
        text: parsed.data.text,
        repoSlug: parsed.data.repo_slug,
        spaceId: parsed.data.space_id,
      };
    } catch {
      return null;
    }
  }

  protected buildOutboundFrame(
    threadId: string,
    text: string,
    envelope: OutboundEnvelope,
  ): Record<string, unknown> {
    return {
      type: "feishu_reply",
      thread_id: threadId,
      seq: envelope.event.seq,
      egress_level: this.egressLevel,
      text,
    };
  }
}

const SlackSocketInboundSchema = z.object({
  envelope_id: z.string().min(1).max(256),
  event_id: z.string().min(1).max(256),
  user_id: z.string().min(1).max(256),
  channel_id: z.string().min(1).max(256),
  thread_ts: z.string().min(1).max(128),
  text: z.string().min(1).max(64_000),
  repo_slug: z.string().max(256).optional(),
  space_id: z.string().max(256).optional(),
});

export class SlackSocketAdapter extends BaseOutboundImAdapter {
  readonly id = "slack";

  protected parseInboundFrame(raw: string): ParsedInboundImEvent | null {
    try {
      const parsed = SlackSocketInboundSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return null;
      return {
        externalEventId: parsed.data.event_id,
        senderId: parsed.data.user_id,
        externalThreadId: `${parsed.data.channel_id}:${parsed.data.thread_ts}`,
        text: parsed.data.text,
        repoSlug: parsed.data.repo_slug,
        spaceId: parsed.data.space_id,
        ackFrame: { envelope_id: parsed.data.envelope_id },
      };
    } catch {
      return null;
    }
  }

  protected buildOutboundFrame(
    threadId: string,
    text: string,
    envelope: OutboundEnvelope,
  ): Record<string, unknown> {
    const [channelId, threadTs] = threadId.split(":");
    return {
      type: "slack_reply",
      channel_id: channelId ?? threadId,
      thread_ts: threadTs ?? "",
      seq: envelope.event.seq,
      egress_level: this.egressLevel,
      text,
    };
  }
}
