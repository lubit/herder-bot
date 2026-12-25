import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrainEngine } from "../../src/chat/brain.ts";
import { HerdrLocalChannelAdapter, InboundHub } from "../../src/chat/channel.ts";
import {
  SqliteChatStore, ToolApprovalRequestSchema, ToolApprovalResolvedSchema,
  type ApprovalDecision, type ChatEventRecord, type ToolApprovalRequest,
} from "../../src/chat/contracts.ts";
import { ChatServer } from "../../src/chat/server.ts";
import { ScopedBotTokens } from "../../src/core/bot-context.ts";
import { loadConfig, type PermissionMode } from "../../src/core/config.ts";
import { openDatabase } from "../../src/core/db.ts";
import { BotRuntimeManager } from "../../src/daemon/bot-runtime-manager.ts";

const chatId = "main:approvals";
const secret = "approval-fixture-secret-value";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function canUse(id: string, toolName: string, input: object, details: { display_name?: string; description?: string; decision_reason?: string } = {}) {
  return {
    type: "control_request", request_id: id,
    request: { subtype: "can_use_tool", tool_name: toolName, display_name: toolName, input, ...details },
  };
}

// This fixture only exchanges protocol frames. Tool commands are never evaluated.
const fakeCli = String.raw`
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [, , plansPath, logPath, exitPath, ...argv] = process.argv;
const plans = JSON.parse(readFileSync(plansPath, "utf8"));
const log = (entry) => appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const pending = new Set();
let turn = "";
const finish = () => emit({ type: "result", is_error: false, result: "finished " + turn });
log({ event: "spawn", argv });
emit({ type: "system", subtype: "init", model: "fixture" });
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_response") {
    log({ event: "response", turn, response: frame.response });
    if (pending.delete(frame.response.request_id) && pending.size === 0) finish();
    continue;
  }
  if (frame.type !== "user") continue;
  turn = frame.message.content[0].text.split("### Current Message\n").at(-1).trim();
  log({ event: "turn", turn });
  const requests = plans[turn] ?? [];
  for (const request of requests) {
    pending.add(request.request_id);
    emit(request);
  }
  if (pending.size === 0) finish();
  if (turn === "exits") {
    while (!existsSync(exitPath)) await Bun.sleep(10);
    process.exit(7);
  }
}
`;

type LogEntry =
  | { readonly event: "spawn"; readonly pid: number; readonly argv: string[] }
  | { readonly event: "turn"; readonly pid: number; readonly turn: string }
  | { readonly event: "response"; readonly pid: number; readonly turn: string; readonly response: {
    readonly subtype: string; readonly request_id: string; readonly response: Record<string, unknown>;
  } };

async function waitFor<T>(find: () => T | undefined | false | Promise<T | undefined | false>, description: string, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await find();
    if (value !== undefined && value !== false) return value;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for " + description);
}

async function start(plans: Readonly<Record<string, readonly ReturnType<typeof canUse>[]>>, options: {
  mode?: PermissionMode; timeoutMs?: number; seed?: (store: SqliteChatStore) => void;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "herdr-approval-flow-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: root, PATH: root, HERDR_APP_HOME: join(root, "herdr-app"),
    HERDR_BOT_CONFIG_DIR: join(root, "config"), HERDR_BOT_STATE_DIR: join(root, "state"),
  };
  const main = loadConfig(env);
  mkdirSync(join(main.configDir, "bots", "qa"));
  const mainPath = join(main.botDir, "bot.toml");
  const scriptPath = join(root, "fake-cli.ts");
  const plansPath = join(root, "plans.json");
  const logPath = join(root, "cli.jsonl");
  const exitPath = join(root, "exit");
  writeFileSync(scriptPath, fakeCli);
  writeFileSync(plansPath, JSON.stringify(plans));
  const launch = JSON.stringify([process.execPath, scriptPath, plansPath, logPath, exitPath]);
  const source = 'allow_shell_launcher = false\n[model] # preserve this comment\nprovider = "claude"\n'
    + 'permission_mode = ' + JSON.stringify(options.mode ?? "ask") + '\n'
    + 'approval_timeout_ms = ' + (options.timeoutMs ?? 300_000) + '\n'
    + '[agents.claude]\nargv = ' + launch + '\n[dlp]\nsecrets = ' + JSON.stringify([secret]) + '\n';
  writeFileSync(mainPath, source);
  const db = openDatabase(main.dbPath);
  cleanups.push(() => db.close());
  const store = new SqliteChatStore(db, { secrets: [secret] });
  options.seed?.(store);
  const hub = new InboundHub();
  const localAdapter = new HerdrLocalChannelAdapter();
  hub.register(localAdapter);
  const runtimes = new BotRuntimeManager({ db, store, hub, env, baseConfig: main, persistent: true });
  cleanups.push(async () => { await runtimes.closeAll(); await hub.stopAll(); });
  const botTokens = new ScopedBotTokens();
  const server = new ChatServer({ db, store, hub, localAdapter, runtimes, botTokens, endpointPath: join(main.stateDir, "endpoint.json") });
  cleanups.push(() => server.stop());
  const { port, token } = await server.start();
  const request = (path: string, body?: unknown, bearer = token) => fetch("http://127.0.0.1:" + port + path, {
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(2_000),
  });
  const approvalsPath = (chat = chatId) => "/v1/chat/approvals?" + new URLSearchParams({ chat_id: chat });
  const snapshot = async (chat = chatId) => {
    const response = await request(approvalsPath(chat));
    expect(response.status).toBe(200);
    const data = await response.json() as ReturnType<BrainEngine["listApprovals"]>;
    expect(data).toMatchObject({ ok: true, chat_id: chat });
    expect(Number.isSafeInteger(data.last_seq)).toBe(true);
    return data;
  };
  const waitApprovals = (count: number, chat = chatId) => waitFor(async () => {
    const { approvals } = await snapshot(chat);
    return approvals.length === count && approvals.map((approval) => ToolApprovalRequestSchema.parse(approval));
  }, count + " pending approvals for " + chat);
  const decidePath = "/v1/chat/approvals/decide";
  const decisionBody = (approval: ToolApprovalRequest, decision: ApprovalDecision, message?: string) => ({
    chat_id: approval.chat_id, approval_id: approval.approval_id, turn_id: approval.turn_id, decision, message,
  });
  const decide = async (approval: ToolApprovalRequest, decision: ApprovalDecision, message?: string) => {
    const response = await request(decidePath, decisionBody(approval, decision, message));
    expect(response.status).toBe(200);
    return await response.json() as ReturnType<BrainEngine["decideApproval"]>;
  };
  let nextMessage = 0;
  const send = async (text: string, chat = chatId) => {
    const response = await request("/v1/chat/send", { chat_id: chat, client_msg_id: "fixture-" + ++nextMessage, text });
    expect(response.status).toBe(202);
    return (await response.json() as { turn_id: string }).turn_id;
  };
  const events = (turnId: string, chat = chatId) => store.listEventsAfter(chat, 0).filter((event) => event.turn_id === turnId);
  const resolutions = (turnId: string, chat = chatId) => events(turnId, chat)
    .filter(({ kind }) => kind === "tool_approval_resolved").map(({ payload }) => ToolApprovalResolvedSchema.parse(payload));
  const done = (turnId: string, timeoutMs?: number, chat = chatId) => waitFor(
    () => events(turnId, chat).find(({ kind }) => kind === "turn_done"), "turn_done for " + turnId, timeoutMs,
  );
  const logs = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogEntry) : [];
  const responses = (turn: string) => logs().flatMap((entry) => entry.event === "response" && entry.turn === turn ? [entry.response] : []);
  const connect = async (afterSeq: number) => {
    const socket = new WebSocket("ws://127.0.0.1:" + port + "/v1/ws");
    cleanups.push(() => socket.close());
    const frames: Array<Partial<ChatEventRecord> & { type?: string }> = [];
    socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", token, chat_id: chatId, after_seq: afterSeq })));
    socket.addEventListener("message", (message) => frames.push(JSON.parse(String(message.data))));
    await waitFor(() => frames.find(({ type }) => type === "auth_ok"), "WebSocket authentication");
    return { socket, frames };
  };
  return {
    approvalsPath, connect, decidePath, decisionBody, decide, done, events, logs, mainPath, request, resolutions,
    responses, send, snapshot, source, store, waitApprovals, botTokens, exit: () => writeFileSync(exitPath, ""),
  };
}

it("streams two approvals, recovers their FIFO snapshot after reconnect and resumes only when both resolve", async () => {
  const flow = await start({ double: [canUse("one", "WebSearch", { query: "fixture" }), canUse("two", "Edit", { file_path: "fixture.txt" })] });
  const firstSocket = await flow.connect(0);
  const turnId = await flow.send("double");
  const [first, second] = await flow.waitApprovals(2);
  expect(first!.request_id).toBe("one");
  expect(second!.request_id).toBe("two");
  expect(flow.store.getTurn(turnId)?.status).toBe("needs_you");
  await waitFor(() => firstSocket.frames.filter(({ kind }) => kind === "tool_approval_request").length === 2, "both streamed approvals");
  firstSocket.socket.close();
  await waitFor(() => firstSocket.socket.readyState === WebSocket.CLOSED, "first socket disconnect");
  const recovered = await flow.snapshot();
  expect(recovered.approvals).toEqual([first, second]);
  expect(recovered.last_seq).toBe(flow.store.latestEventSeq(chatId));
  const secondSocket = await flow.connect(recovered.last_seq);
  expect((await flow.request("/v1/chat/clear", { chat_id: chatId })).status).toBe(409);
  expect((await flow.request(flow.decidePath, flow.decisionBody(second!, "allow_session"))).status).toBe(400);

  expect(await flow.decide(second!, "deny", "fixture denied")).toMatchObject({ decision: "deny", already_resolved: false });
  expect(flow.store.getTurn(turnId)?.status).toBe("needs_you");
  expect((await flow.snapshot()).approvals).toEqual([first]);
  expect(await flow.decide(first!, "allow_once")).toMatchObject({ decision: "allow_once", already_resolved: false });
  expect(await flow.decide(first!, "deny")).toMatchObject({ decision: "allow_once", already_resolved: true });
  expect((await flow.done(turnId)).payload.status).toBe("succeeded");
  expect((await flow.snapshot()).approvals).toEqual([]);
  expect(flow.responses("double")).toEqual([
    { subtype: "success", request_id: "two", response: { behavior: "deny", message: "fixture denied" } },
    { subtype: "success", request_id: "one", response: { behavior: "allow", updatedInput: { query: "fixture" } } },
  ]);
  const firstResolution = flow.events(turnId).findIndex(({ kind }) => kind === "tool_approval_resolved");
  expect(flow.events(turnId).slice(firstResolution, firstResolution + 3).map(({ kind, payload }) => [kind, payload.status ?? payload.decision]))
    .toEqual([["tool_approval_resolved", "deny"], ["tool_approval_resolved", "allow_once"], ["turn_status", "running"]]);
  await waitFor(() => secondSocket.frames.some(({ kind }) => kind === "turn_done"), "reconnected turn completion");
  expect(secondSocket.frames.filter(({ kind }) => kind === "tool_approval_resolved").map(({ payload }) => payload?.decision))
    .toEqual(["deny", "allow_once"]);
});

it("redacts approval events and snapshots while echoing the unchanged request ID and input to the CLI", async () => {
  const input = { command: "curl https://example.test/" + secret, credentials: { password: "nested-fixture" }, flags: [1, true] };
  const requestId = "fixture-\x1b[31mred\x1b[0m-" + secret;
  const flow = await start({ redact: [canUse(requestId, "Bash", input, {
    display_name: "\x1b[32mRun\x1b[0m\u0007", description: "token=" + secret + "\n" + "文".repeat(300), decision_reason: "\r\u202Ereview",
  })] });
  const turnId = await flow.send("redact");
  const [approval] = await flow.waitApprovals(1);
  expect(approval).toMatchObject({ request_id: "fixture-red-[REDACTED]", summary: "curl https://example.test/[REDACTED]",
    display_name: "Run", rule_key: "Bash(curl https://example.test/[REDACTED])", decision_reason: "review" });
  expect(Array.from(approval!.description!)).toHaveLength(240);
  expect(approval!.description?.startsWith("token=[REDACTED] ")).toBe(true);
  await flow.decide(approval!, "allow_once");
  await flow.done(turnId);
  const persisted = JSON.stringify(flow.events(turnId));
  expect(persisted).toContain("[REDACTED]");
  expect(persisted).not.toContain(secret);
  expect(persisted).not.toContain("nested-fixture");
  expect(persisted).not.toContain("rawInput");
  expect(flow.responses("redact")).toEqual([{ subtype: "success", request_id: requestId,
    response: { behavior: "allow", updatedInput: input } }]);
});

it("uses an exact rule only in the owning CLI session and clears it with chat context", async () => {
  const same = { command: "curl https://example.test/a" };
  const flow = await start({
    grant: [canUse("grant", "Bash", same)], repeat: [canUse("repeat", "Bash", same)],
    different: [canUse("different", "Bash", { command: "curl https://example.test/b" })],
  });
  await flow.send("grant");
  const [approval] = await flow.waitApprovals(1);
  expect(await flow.decide(approval!, "allow_session")).toMatchObject({ decision: "allow_session", already_resolved: false });
  await flow.done(approval!.turn_id);
  const repeated = await flow.send("repeat");
  await flow.done(repeated);
  expect(flow.events(repeated).some(({ kind }) => kind === "tool_approval_request")).toBe(false);
  expect(flow.resolutions(repeated)).toMatchObject([{ decision: "allow_session", reason: "session_rule" }]);
  expect(flow.responses("repeat")).toEqual([{ subtype: "success", request_id: "repeat",
    response: { behavior: "allow", updatedInput: same } }]);

  const different = await flow.send("different");
  const [differentApproval] = await flow.waitApprovals(1);
  expect(differentApproval?.rule_key).toBe("Bash(curl https://example.test/b)");
  await flow.decide(differentApproval!, "deny");
  await flow.done(different);
  expect((await flow.request("/v1/chat/clear", { chat_id: chatId })).status).toBe(200);
  const cleared = await flow.send("repeat");
  const [newApproval] = await flow.waitApprovals(1);
  expect(newApproval?.turn_id).toBe(cleared);
  await flow.decide(newApproval!, "deny");
  await flow.done(cleared);
  const turns = flow.logs().filter(({ event }) => event === "turn");
  expect(turns[0]?.pid).toBe(turns[1]?.pid);
  expect(turns[0]?.pid).not.toBe(turns[3]?.pid);
});

it("rejects bot tokens, wrong chats or turns, invalid decisions and interactive modes for non-main bots", async () => {
  const flow = await start({ guarded: [canUse("guarded", "WebSearch", { query: "fixture" })] });
  const turnId = await flow.send("guarded");
  const [approval] = await flow.waitApprovals(1);
  const body = flow.decisionBody(approval!, "allow_once");
  const botToken = flow.botTokens.issue({ botId: "main", chatId, turnId, turnKind: "user" });
  expect((await flow.request(flow.approvalsPath(), undefined, botToken)).status).toBe(403);
  expect((await flow.request(flow.decidePath, body, botToken)).status).toBe(403);
  expect((await flow.request("/v1/permissions", undefined, botToken)).status).toBe(403);
  expect((await flow.request("/v1/permissions", { permission_mode: "none" }, botToken)).status).toBe(403);
  expect((await flow.request("/v1/permissions", { bot_id: "qa", permission_mode: "ask" })).status).toBe(400);
  expect((await flow.request("/v1/permissions", { bot_id: "qa", permission_mode: "auto" })).status).toBe(400);
  expect((await flow.request(flow.decidePath, { ...body, chat_id: "other" })).status).toBe(403);
  expect((await flow.snapshot("other")).approvals).toEqual([]);
  expect((await flow.request(flow.decidePath, { ...body, turn_id: "old-turn" })).status).toBe(409);
  expect((await flow.request(flow.decidePath, { ...body, approval_id: "unknown" })).status).toBe(404);
  expect((await flow.request(flow.decidePath, { ...body, decision: "always" })).status).toBe(400);
  expect((await flow.snapshot()).approvals).toEqual([approval]);
  await flow.decide(approval!, "allow_once");
  await flow.done(turnId);
});

it("auto-allows read-only compound commands with audit events and no pending approvals", async () => {
  const inputs = [
    "ls -la /tmp && ls -la /var",
    "git -C /repo status -sb && git -C /repo diff --stat",
    "git -C /repo log -n 5 --oneline && echo '---'",
    "which rkm && rkm --help | head -n 25",
    "mtskills i --help && echo '---' && mtskills fetchdata --help",
    "rkm get A && rkm get B",
    "git -C /repo branch -a; git -C /repo tag -l 'v*'",
    'echo "a && b" 2>/dev/null && cat /tmp/x 2>&1 | wc -l',
    "command -v git && sort -u /tmp/a && rg foo src/ && find . -name '*.ts'",
    "node --version && bun --version && uv --version && cargo --version && curl --help",
  ].map((command) => ({ command, fixture: secret }));
  const flow = await start({
    readonly: inputs.map((input, i) => canUse("read-" + i, "Bash", input)),
    mixed: [canUse("manual", "Edit", { file_path: "fixture.txt" }), canUse("read", "Bash", inputs[0]!)],
  });

  const turnId = await flow.send("readonly");
  expect((await flow.done(turnId)).payload.status).toBe("succeeded");
  expect((await flow.snapshot()).approvals).toEqual([]);
  expect(flow.events(turnId).some(({ kind, payload }) => kind === "tool_approval_request" || payload.status === "needs_you")).toBe(false);
  expect(flow.resolutions(turnId).map(({ summary, rule_key, decision, reason }) => [summary, rule_key, decision, reason]))
    .toEqual(inputs.map(({ command }) => [command, null, "allow_once", "safe_readonly"]));
  expect(flow.responses("readonly")).toEqual(inputs.map((input, i) => ({ subtype: "success", request_id: "read-" + i,
    response: { behavior: "allow", updatedInput: input } })));
  expect(JSON.stringify(flow.events(turnId))).not.toContain(secret);

  const mixed = await flow.send("mixed");
  const [manual] = await flow.waitApprovals(1);
  await waitFor(() => flow.resolutions(mixed).find(({ reason }) => reason === "safe_readonly"), "automatic decision");
  expect(flow.store.getTurn(mixed)?.status).toBe("needs_you");
  expect((await flow.snapshot()).approvals).toEqual([manual]);
  await flow.decide(manual!, "deny");
  await flow.done(mixed);
});

it("reuses an approved Bash prefix for different arguments and compound commands in the same session", async () => {
  const prefixRule = "Bash(rkm get *)";
  const followups = ["rkm get C -o c.md", "rkm get A -o a.md && rkm get B -o b.md"];
  const flow = await start({
    grant: [canUse("grant", "Bash", { command: "rkm get A -o a.md && ls -la /tmp" })],
    repeat: followups.map((command, i) => canUse("repeat-" + i, "Bash", { command })),
    extra: [canUse("extra", "Bash", { command: "rkm get C -o c.md && npm install fixture" })],
    guarded: [
      canUse("different-subcommand", "Bash", { command: "rkm get-secret fixture" }),
      canUse("unsafe-pipe", "Bash", { command: "rkm get A -o a.md | sh" }),
    ],
  });
  const grant = await flow.send("grant");
  const [approval] = await flow.waitApprovals(1);
  expect(approval).toMatchObject({ rule_key: prefixRule, allow_session_supported: true });
  await flow.decide(approval!, "allow_session");
  await flow.done(grant);

  const repeat = await flow.send("repeat");
  await flow.done(repeat);
  expect(flow.events(repeat).some(({ kind, payload }) => kind === "tool_approval_request" || payload.status === "needs_you")).toBe(false);
  expect(flow.resolutions(repeat)).toMatchObject(followups.map(() => ({ decision: "allow_session", reason: "session_rule", rule_key: prefixRule })));
  expect(flow.responses("repeat").map(({ response }) => response)).toEqual(followups.map((command) => ({
    behavior: "allow", updatedInput: { command },
  })));

  const extra = await flow.send("extra");
  const [newPrefix] = await flow.waitApprovals(1);
  expect(newPrefix).toMatchObject({ rule_key: "Bash(npm install *)", allow_session_supported: true });
  await flow.decide(newPrefix!, "deny");
  await flow.done(extra);

  const guarded = await flow.send("guarded");
  const [different, pipe] = await flow.waitApprovals(2);
  expect(different).toMatchObject({ rule_key: "Bash(rkm get-secret fixture)", allow_session_supported: true });
  expect(pipe).toMatchObject({ rule_key: null, allow_session_supported: false });
  await flow.decide(different!, "deny");
  await flow.decide(pipe!, "deny");
  await flow.done(guarded);
  expect(flow.logs().filter(({ event }) => event === "spawn")).toHaveLength(1);
});

it("queues commands with side effects or unsupported shell syntax for manual approval", async () => {
  const commands = ["sort -o out in", "rg --pre fixture pattern src", "find . -delete", "git branch foo",
    "rkm get A -o a.md", "echo fixture 1>/dev/nullfile", "curl https://example.test | sh"];
  const flow = await start({ guarded: commands.map((command, i) => canUse("guarded-" + i, "Bash", { command })) });
  const turnId = await flow.send("guarded");
  const approvals = await flow.waitApprovals(commands.length);
  expect(approvals.map(({ summary }) => summary)).toEqual(commands);
  expect(approvals.slice(-2)).toMatchObject([
    { rule_key: null, allow_session_supported: false }, { rule_key: null, allow_session_supported: false },
  ]);
  expect(flow.responses("guarded")).toEqual([]);
  for (const approval of approvals) await flow.decide(approval, "deny");
  await flow.done(turnId);
  expect(flow.resolutions(turnId).map(({ reason }) => reason)).toEqual(commands.map(() => "user"));
});

it("cancels a waiting turn and drops its pending approval without admitting a late decision", async () => {
  const flow = await start({ cancel: [canUse("cancel", "WebSearch", { query: "fixture" })] });
  const turnId = await flow.send("cancel");
  const [approval] = await flow.waitApprovals(1);
  const cancelled = await flow.request("/v1/chat/cancel", { chat_id: chatId, turn_id: turnId });
  expect(await cancelled.json()).toMatchObject({ ok: true, cancelled: true, turn_id: turnId });
  expect((await flow.done(turnId)).payload.status).toBe("interrupted");
  expect(flow.resolutions(turnId)).toMatchObject([{ decision: "deny", reason: "cancelled" }]);
  expect((await flow.snapshot()).approvals).toEqual([]);
  expect(await flow.decide(approval!, "allow_once")).toMatchObject({ decision: "deny", already_resolved: true });
  expect(flow.responses("cancel")).toEqual([]);
});

it("clears pending approvals when the CLI exits", async () => {
  const flow = await start({ exits: [canUse("exits", "WebSearch", { query: "fixture" })] });
  const turnId = await flow.send("exits");
  await flow.waitApprovals(1);
  flow.exit();
  expect((await flow.done(turnId)).payload.status).toBe("failed");
  expect(flow.resolutions(turnId)).toMatchObject([{ decision: "deny", reason: "process_exit" }]);
  expect((await flow.snapshot()).approvals).toEqual([]);
});

it("denies an expired approval and sends a timeout response to the waiting CLI", async () => {
  const flow = await start({ timeout: [canUse("timeout", "WebSearch", { query: "fixture" })] }, { timeoutMs: 5_000 });
  const turnId = await flow.send("timeout");
  const [approval] = await flow.waitApprovals(1);
  expect(approval!.expires_at - approval!.created_at).toBe(5_000);
  expect((await flow.done(turnId, 8_000)).payload.status).toBe("succeeded");
  expect(flow.resolutions(turnId)).toMatchObject([{ decision: "deny", reason: "timeout" }]);
  expect(flow.responses("timeout")).toEqual([{ subtype: "success", request_id: "timeout",
    response: { behavior: "deny", message: "Tool approval timed out" } }]);
  expect(await flow.decide(approval!, "allow_once")).toMatchObject({ decision: "deny", already_resolved: true });
}, 12_000);

it("hot switches permission mode, preserves TOML and retires the session and its rules on downgrade", async () => {
  const flow = await start({ grant: [canUse("grant", "WebSearch", { query: "fixture" })],
    pending: [canUse("pending", "WebFetch", { url: "https://example.test" })] }, { mode: "none" });
  const mode = async (permission_mode?: PermissionMode) => {
    const response = await flow.request("/v1/permissions", permission_mode === undefined ? undefined : { permission_mode });
    expect(response.status).toBe(200);
    return await response.json();
  };
  expect(await mode()).toEqual({ ok: true, bot_id: "main", permission_mode: "none", approval_timeout_ms: 300_000,
    extra_allowed_tools: [], supported_providers: ["claude", "claude-carbon"] });
  await flow.done(await flow.send("before-ask"));
  expect(await mode("ask")).toMatchObject({ permission_mode: "ask" });
  expect(readFileSync(flow.mainPath, "utf8")).toBe(flow.source.replace('permission_mode = "none"', 'permission_mode = "ask"'));
  const grant = await flow.send("grant");
  const [allow] = await flow.waitApprovals(1);
  await flow.decide(allow!, "allow_session");
  await flow.done(grant);
  const pending = await flow.send("pending");
  await flow.waitApprovals(1);
  expect(await mode("none")).toMatchObject({ permission_mode: "none" });
  expect((await flow.snapshot()).approvals).toEqual([]);
  await flow.done(pending);
  expect(flow.resolutions(pending)).toMatchObject([{ decision: "deny", reason: "mode_downgrade" }]);
  expect(flow.responses("pending")).toMatchObject([{ response: { behavior: "deny" } }]);
  expect(readFileSync(flow.mainPath, "utf8")).toBe(flow.source);

  await mode("ask");
  const afterDowngrade = await flow.send("grant");
  const [renewed] = await flow.waitApprovals(1);
  expect(renewed?.turn_id).toBe(afterDowngrade);
  await flow.decide(renewed!, "deny");
  await flow.done(afterDowngrade);
  const spawns = flow.logs().filter((entry) => entry.event === "spawn");
  expect(new Set(spawns.map(({ pid }) => pid)).size).toBe(3);
  expect(spawns.map(({ argv }) => argv[argv.indexOf("--permission-prompts") + 1])).toEqual(["none", "host", "host"]);
});

for (const nextMode of ["ask", "none"] as const) {
  it("stops the active auto process and clears its approvals and rules on switching to " + nextMode, async () => {
    const flow = await start({
      grant: [canUse("grant", "WebSearch", { query: "fixture" })],
      pending: [canUse("pending", "Write", { file_path: "fixture.txt" })],
    }, { mode: "auto" });
    const grant = await flow.send("grant");
    const [approval] = await flow.waitApprovals(1);
    await flow.decide(approval!, "allow_session");
    await flow.done(grant);
    const firstSpawn = flow.logs().find((entry) => entry.event === "spawn")!;
    expect(firstSpawn.argv.slice(firstSpawn.argv.indexOf("--permission-mode"), firstSpawn.argv.indexOf("--permission-prompts") + 4))
      .toEqual(["--permission-mode", "auto", "--permission-prompts", "host", "--permission-prompt-tool", "stdio"]);

    const pending = await flow.send("pending");
    const [oldApproval] = await flow.waitApprovals(1);
    const active = flow.logs().find((entry) => entry.event === "turn" && entry.turn === "pending");
    expect(active?.pid).toBe(firstSpawn.pid);
    const change = await flow.request("/v1/permissions", { permission_mode: nextMode });
    expect(change.status).toBe(200);
    expect(await change.json()).toMatchObject({ permission_mode: nextMode });
    expect(readFileSync(flow.mainPath, "utf8")).toBe(flow.source.replace('permission_mode = "auto"', 'permission_mode = "' + nextMode + '"'));
    expect((await flow.snapshot()).approvals).toEqual([]);
    await flow.done(pending);
    expect(flow.resolutions(pending)).toMatchObject([{ decision: "deny", reason: "mode_downgrade" }]);
    expect(await flow.decide(oldApproval!, "allow_once")).toMatchObject({ decision: "deny", already_resolved: true });
    await waitFor(() => {
      try { process.kill(firstSpawn.pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        throw error;
      }
      return false;
    }, "old auto CLI process exit");

    if (nextMode === "none") expect((await flow.request("/v1/permissions", { permission_mode: "ask" })).status).toBe(200);
    const fresh = await flow.send("grant");
    const [freshApproval] = await flow.waitApprovals(1);
    expect(freshApproval).toMatchObject({ turn_id: fresh, rule_key: "WebSearch" });
    await flow.decide(freshApproval!, "deny");
    await flow.done(fresh);
    const spawns = flow.logs().filter((entry) => entry.event === "spawn");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.pid).not.toBe(firstSpawn.pid);
    expect(spawns[1]!.argv).not.toContain("--permission-mode");
    expect(spawns[1]!.argv).toContain("host");
  });
}

it("denies pending requests and returns a conflict when bot.toml was downgraded on disk", async () => {
  const flow = await start({ disk: [canUse("first", "WebSearch", {}), canUse("second", "WebSearch", {})] });
  const turnId = await flow.send("disk");
  const [first] = await flow.waitApprovals(2);
  writeFileSync(flow.mainPath, flow.source.replace('permission_mode = "ask"', 'permission_mode = "none"'));
  const response = await flow.request(flow.decidePath, flow.decisionBody(first!, "allow_once"));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: "mode_downgrade" });
  await flow.done(turnId);
  expect(flow.resolutions(turnId).map(({ decision, reason }) => [decision, reason]))
    .toEqual([["deny", "mode_downgrade"], ["deny", "mode_downgrade"]]);
  expect((await flow.snapshot()).approvals).toEqual([]);
});

it("recovers a persisted needs_you turn when a daemon starts with no pending CLI process", async () => {
  let turnId = "";
  const flow = await start({}, { seed: (store) => {
    turnId = store.submitTurn({ chat_id: chatId, client_msg_id: "previous", user_text: "previous" }).turn.turn_id;
    store.startQueuedTurn(turnId, Date.now());
    store.updateTurnStatus(turnId, "needs_you");
  } });
  expect(flow.store.getTurn(turnId)?.status).toBe("interrupted");
  expect((await flow.done(turnId)).payload.status).toBe("interrupted");
  expect((await flow.snapshot()).approvals).toEqual([]);
});
