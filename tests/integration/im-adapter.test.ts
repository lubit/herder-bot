import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { distillEpisode } from "../../src/memory/distiller.ts";
import {
  BrainEngine,
  DeterministicStreamModelProvider,
  FtsMemoryRecallProvider,
} from "../../src/chat/brain.ts";
import { InboundHub, type InboundMessage } from "../../src/chat/channel.ts";
import { InMemoryChatStore, SqliteChatStore, type ModelStreamRequest, type SendChatInput } from "../../src/chat/contracts.ts";
import {
  FeishuAdapter,
  OutboundNotifyGate,
  SlackSocketAdapter,
  type ImSocketTransport,
} from "../../src/chat/im-adapters.ts";

function toSendInput(msg: InboundMessage): SendChatInput {
  return {
    ...msg,
    context_refs: msg.context_refs ? [...msg.context_refs] : undefined,
  };
}

class MockImTransport implements ImSocketTransport {
  readonly sentFrames: Array<Record<string, unknown>> = [];
  readonly connectedUrls: string[] = [];
  private onFrameHandler: ((raw: string) => void) | null = null;
  closed = false;

  async connect(
    url: string,
    handlers: { readonly onFrame: (raw: string) => void; readonly onClose?: () => void },
  ) {
    this.connectedUrls.push(url);
    this.onFrameHandler = handlers.onFrame;
    this.closed = false;
    return {
      send: async (raw: string) => {
        this.sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      },
      close: async () => {
        this.closed = true;
        handlers.onClose?.();
      },
    };
  }

  pushInbound(payload: Record<string, unknown>): void {
    if (!this.onFrameHandler) {
      throw new Error("Transport is not connected");
    }
    this.onFrameHandler(JSON.stringify(payload));
  }
}

describe("Wave 2.5: External IM ChannelAdapters (Feishu / Slack Socket Mode)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("cancels outbound IM notification when marked seen in Herdr within grace period, and sends after expiry", async () => {
    const delivered: string[] = [];
    const gate = new OutboundNotifyGate({ graceMs: 45 });
    cleanups.push(() => gate.dispose());

    // Case 1: seen in Herdr within 45ms grace window -> auto-canceled
    const first = gate.schedule("feishu:thread-1", 10, () => {
      delivered.push("seq-10");
    });
    const canceledCount = gate.markSeenInHerdr("feishu:thread-1", 10);
    expect(canceledCount).toBe(1);
    const firstOutcome = await first.done;
    expect(firstOutcome.sent).toBe(false);
    expect(firstOutcome.canceledReason).toBe("seen_in_herdr");

    // Case 2: NOT seen in Herdr -> delivered after grace window expires
    const second = gate.schedule("feishu:thread-1", 11, () => {
      delivered.push("seq-11");
    });
    const secondOutcome = await second.done;
    expect(secondOutcome.sent).toBe(true);
    expect(delivered).toEqual(["seq-11"]);
  });

  it("deduplicates redelivered external IM events and blocks non-allowlisted users", async () => {
    const store = new InMemoryChatStore();
    const hub = new InboundHub();
    const transport = new MockImTransport();
    const modelProvider = new DeterministicStreamModelProvider({
      responseBuilder: (req) => [`Handled: ${req.userText}`],
    });
    const brain = new BrainEngine({ store, hub, modelProvider });

    const feishu = new FeishuAdapter({
      endpointUrl: "wss://open.feishu.cn/ws/v2",
      allowedUserIds: ["ou_allowed_owner"],
      egressLevel: "L2",
      graceMs: 10,
      transport,
    });
    hub.register(feishu);
    hub.onInbound(async (msg) => {
      await brain.runTurn(toSendInput(msg));
    });
    await hub.startAll();
    cleanups.push(() => hub.stopAll());

    // 1) Non-allowlisted user must be blocked and never reach BrainEngine
    transport.pushInbound({
      event_id: "evt_unauth_1",
      sender_id: "ou_stranger_999",
      thread_id: "om_thread_1",
      text: "steal secrets",
    });
    await Bun.sleep(30);
    expect(modelProvider.capturedRequests).toHaveLength(0);
    expect(feishu.blockedEvents).toHaveLength(1);
    expect(feishu.blockedEvents[0]?.senderId).toBe("ou_stranger_999");

    // 2) Allowlisted user sends event twice (redelivery with identical event_id)
    const validEvent = {
      event_id: "evt_dup_42",
      sender_id: "ou_allowed_owner",
      thread_id: "om_thread_1",
      text: "check deployment status",
    };
    transport.pushInbound(validEvent);
    transport.pushInbound(validEvent);
    await Bun.sleep(60);

    expect(modelProvider.capturedRequests).toHaveLength(1);
    expect(transport.sentFrames.filter((f) => f.type === "feishu_reply")).toHaveLength(1);
  });

  it("enforces L1 metadata-only zero body leak and L2 DLP secret redaction on outbound delivery", async () => {
    const rawSecret = "sk-proj-secretvalue1234567890abcdef";
    const sensitiveBody = `Fix in /Users/alice/private/pay.ts using key ${rawSecret} and SQL SELECT * FROM cards`;

    // --- L1 Adapter: zero body leak ---
    const storeL1 = new InMemoryChatStore();
    const hubL1 = new InboundHub();
    const transportL1 = new MockImTransport();
    const brainL1 = new BrainEngine({
      store: storeL1,
      hub: hubL1,
      modelProvider: new DeterministicStreamModelProvider({
        responseBuilder: () => [sensitiveBody],
      }),
    });
    const feishuL1 = new FeishuAdapter({
      endpointUrl: "wss://open.feishu.cn/ws/v2",
      allowedUserIds: ["ou_owner"],
      egressLevel: "L1",
      graceMs: 10,
      transport: transportL1,
    });
    hubL1.register(feishuL1);
    hubL1.onInbound(async (msg) => { await brainL1.runTurn(toSendInput(msg)); });
    await hubL1.startAll();
    cleanups.push(() => hubL1.stopAll());

    transportL1.pushInbound({
      event_id: "evt_l1_1",
      sender_id: "ou_owner",
      thread_id: "th_l1",
      repo_slug: "herdr-bot",
      text: "summarize private fix",
    });
    await Bun.sleep(60);

    const l1Replies = transportL1.sentFrames.filter((f) => f.type === "feishu_reply");
    expect(l1Replies).toHaveLength(1);
    const l1Text = String(l1Replies[0]?.text ?? "");
    expect(l1Text).toContain("L1");
    expect(l1Text).toContain("succeeded");
    expect(l1Text).not.toContain("/Users/alice/private/pay.ts");
    expect(l1Text).not.toContain("SELECT * FROM cards");
    expect(l1Text).not.toContain(rawSecret);

    // --- L2 Adapter: redacted body ---
    const storeL2 = new InMemoryChatStore();
    const hubL2 = new InboundHub();
    const transportL2 = new MockImTransport();
    const brainL2 = new BrainEngine({
      store: storeL2,
      hub: hubL2,
      modelProvider: new DeterministicStreamModelProvider({
        responseBuilder: () => [sensitiveBody],
      }),
    });
    const slackL2 = new SlackSocketAdapter({
      endpointUrl: "wss://wss-primary.slack.com/link/?ticket=abc",
      allowedUserIds: ["U_OWNER"],
      egressLevel: "L2",
      secrets: ["CUSTOM_TOKEN_XYZ"],
      graceMs: 10,
      transport: transportL2,
    });
    hubL2.register(slackL2);
    hubL2.onInbound(async (msg) => { await brainL2.runTurn(toSendInput(msg)); });
    await hubL2.startAll();
    cleanups.push(() => hubL2.stopAll());

    transportL2.pushInbound({
      envelope_id: "env_l2_1",
      event_id: "Ev_l2_1",
      user_id: "U_OWNER",
      channel_id: "D123",
      thread_ts: "1700000000.001",
      text: "share sanitized summary",
    });
    await Bun.sleep(60);

    expect(transportL2.sentFrames.some((f) => f.envelope_id === "env_l2_1")).toBe(true);
    const l2Replies = transportL2.sentFrames.filter((f) => f.type === "slack_reply");
    expect(l2Replies).toHaveLength(1);
    const l2Text = String(l2Replies[0]?.text ?? "");
    expect(l2Text).toContain("[REDACTED]");
    expect(l2Text).not.toContain(rawSecret);
    expect(l2Text).toContain("Fix in");
  });

  it("reuses the exact same BrainEngine and FTS5 memory store across FeishuAdapter and SlackSocketAdapter with zero kernel edits", async () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-bot-im-e2e-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const cfg = loadConfig({
      HERDR_BOT_CONFIG_DIR: join(root, "config"),
      HERDR_BOT_STATE_DIR: join(root, "state"),
    });
    const db = openDatabase(cfg.dbPath);
    cleanups.push(() => db.close());

    distillEpisode(
      { db, memoryDir: cfg.memoryDir },
      {
        episodeId: "ep-im-shared-mem",
        hostId: "local",
        repoSlug: "herdr-bot",
        harness: "claude",
        title: "Use bun:sqlite WAL mode for concurrent reads",
        goal: "Avoid SQLITE_BUSY across daemon and MCP",
        summaryMd: "Always set PRAGMA journal_mode=WAL and busy_timeout=5000.",
        pitfallsMd: "Rollback journal causes lock contention under MCP queries.",
        verifiedLevel: "verified",
        createdAt: Date.UTC(2026, 11, 10, 9, 0, 0),
      },
    );

    const store = new SqliteChatStore(db);
    const hub = new InboundHub();
    const feishuTransport = new MockImTransport();
    const slackTransport = new MockImTransport();
    const modelProvider = new DeterministicStreamModelProvider({
      responseBuilder: (req: ModelStreamRequest) => [
        `Recalled ${req.recalledMemories.length}: ${req.recalledMemories[0]?.md_path ?? "none"}`,
      ],
    });
    const brain = new BrainEngine({
      store,
      hub,
      modelProvider,
      memoryRecall: new FtsMemoryRecallProvider(db),
    });

    const feishu = new FeishuAdapter({
      endpointUrl: "wss://open.feishu.cn/ws/v2",
      allowedUserIds: ["ou_dev"],
      egressLevel: "L2",
      graceMs: 10,
      transport: feishuTransport,
    });
    const slack = new SlackSocketAdapter({
      endpointUrl: "wss://wss-primary.slack.com/link",
      allowedUserIds: ["U_DEV"],
      egressLevel: "L2",
      graceMs: 10,
      transport: slackTransport,
    });
    hub.register(feishu);
    hub.register(slack);
    hub.onInbound(async (msg) => { await brain.runTurn(toSendInput(msg)); });
    await hub.startAll();
    cleanups.push(() => hub.stopAll());

    // Mobile message from Feishu
    feishuTransport.pushInbound({
      event_id: "feishu_mem_1",
      sender_id: "ou_dev",
      thread_id: "t_mobile_1",
      repo_slug: "herdr-bot",
      text: "Why did we use SQLITE_BUSY WAL mode?",
    });
    // Mobile message from Slack
    slackTransport.pushInbound({
      envelope_id: "slack_env_1",
      event_id: "slack_mem_1",
      user_id: "U_DEV",
      channel_id: "C_ENG",
      thread_ts: "1700000100.001",
      repo_slug: "herdr-bot",
      text: "Remind me about WAL mode lock contention",
    });

    await Bun.sleep(80);

    const feishuReply = feishuTransport.sentFrames.find((f) => f.type === "feishu_reply");
    const slackReply = slackTransport.sentFrames.find((f) => f.type === "slack_reply");
    expect(String(feishuReply?.text ?? "")).toContain("episodes/2026-12/ep-im-shared-mem.md");
    expect(String(slackReply?.text ?? "")).toContain("episodes/2026-12/ep-im-shared-mem.md");
    expect(modelProvider.capturedRequests).toHaveLength(2);
  });
});
