import { randomUUID } from "node:crypto";
import type { ChatEventRecord, ContextRef } from "./contracts.ts";

export interface InboundMessage {
  readonly channel: string;
  readonly chat_id: string;
  readonly client_msg_id: string;
  readonly text: string;
  readonly external_thread_id?: string;
  readonly scope_space_id?: string;
  readonly scope_repo?: string;
  readonly context_refs?: readonly ContextRef[];
}

export interface OutboundEnvelope {
  readonly channel: string;
  readonly chat_id: string;
  readonly event: ChatEventRecord;
}

export interface ChannelAdapter {
  readonly id: string;
  start(hub: InboundHub): Promise<void>;
  deliver(event: OutboundEnvelope): Promise<{ receiptId: string }>;
  stop(): Promise<void>;
}

export type InboundMessageHandler = (message: InboundMessage) => Promise<void> | void;
export type OutboundEventListener = (envelope: OutboundEnvelope) => void;

export class InboundHub {
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly inboundHandlers = new Set<InboundMessageHandler>();
  private readonly started = new Set<string>();

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  getAdapter(id: string): ChannelAdapter | undefined {
    return this.adapters.get(id);
  }

  listAdapters(): readonly ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  onInbound(handler: InboundMessageHandler): () => void {
    this.inboundHandlers.add(handler);
    return () => {
      this.inboundHandlers.delete(handler);
    };
  }

  async publishInbound(message: InboundMessage): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const handler of this.inboundHandlers) {
      tasks.push(Promise.resolve(handler(message)));
    }
    await Promise.all(tasks);
  }

  async deliver(envelope: OutboundEnvelope): Promise<readonly { readonly channel: string; readonly receiptId: string }[]> {
    const results: Array<{ readonly channel: string; readonly receiptId: string }> = [];
    const exact = this.adapters.get(envelope.channel);
    if (exact) {
      const receipt = await exact.deliver(envelope);
      results.push({ channel: exact.id, receiptId: receipt.receiptId });
      return results;
    }

    const fallback = this.adapters.get("herdr_local");
    if (fallback) {
      const receipt = await fallback.deliver(envelope);
      results.push({ channel: fallback.id, receiptId: receipt.receiptId });
    }
    return results;
  }

  async startAll(): Promise<void> {
    for (const [id, adapter] of this.adapters.entries()) {
      if (!this.started.has(id)) {
        await adapter.start(this);
        this.started.add(id);
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const [id, adapter] of this.adapters.entries()) {
      if (this.started.has(id)) {
        await adapter.stop();
        this.started.delete(id);
      }
    }
  }
}

export class HerdrLocalChannelAdapter implements ChannelAdapter {
  readonly id = "herdr_local";
  private hub: InboundHub | null = null;
  private running = false;
  private readonly listeners = new Set<OutboundEventListener>();
  private readonly receipts: Array<{ readonly receiptId: string; readonly seq: number; readonly chatId: string }> = [];

  async start(hub: InboundHub): Promise<void> {
    this.hub = hub;
    this.running = true;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.listeners.clear();
    this.hub = null;
  }

  isRunning(): boolean {
    return this.running;
  }

  subscribe(listener: OutboundEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async receiveLocalMessage(
    message: Omit<InboundMessage, "channel">,
  ): Promise<void> {
    if (!this.hub) {
      throw new Error("HerdrLocalChannelAdapter is not started");
    }
    await this.hub.publishInbound({
      ...message,
      channel: this.id,
    });
  }

  async deliver(event: OutboundEnvelope): Promise<{ receiptId: string }> {
    const receiptId = `rcpt_${randomUUID()}`;
    this.receipts.push({
      receiptId,
      seq: event.event.seq,
      chatId: event.chat_id,
    });
    if (this.receipts.length > 500) {
      this.receipts.splice(0, this.receipts.length - 500);
    }

    for (const listener of this.listeners) {
      listener(event);
    }

    return { receiptId };
  }

  recentReceipts(limit = 50): readonly { readonly receiptId: string; readonly seq: number; readonly chatId: string }[] {
    return this.receipts.slice(-limit);
  }
}
