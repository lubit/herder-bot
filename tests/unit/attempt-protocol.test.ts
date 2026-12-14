import { describe, expect, it } from "bun:test";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_EVENT_FILE_BYTES,
  MAX_EVENTS_PER_ATTEMPT,
  answerFileName,
  assertAttemptDirectory,
  consumeWorkerEventFile,
  eventFileName,
  fileIdentity,
  formatPtyAnswerPrompt,
  readWorkerAnswer,
  scanWorkerEvents,
  stageWorkerEvent,
  writeWorkerAnswer,
} from "../../src/worker/attempt-protocol.ts";

interface Fixture {
  readonly root: string;
  readonly attemptDir: string;
  readonly attemptIdentity: string;
  readonly outsideDir: string;
}

function withAttemptFixture(run: (fixture: Fixture) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "herdr-attempt-proto-")));
  const attemptDir = join(root, "attempt");
  const outsideDir = join(root, "outside");
  mkdirSync(attemptDir, { mode: 0o700 });
  chmodSync(attemptDir, 0o700);
  mkdirSync(outsideDir, { mode: 0o700 });
  const attemptIdentity = assertAttemptDirectory(attemptDir);
  try {
    run({ root, attemptDir, attemptIdentity, outsideDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("attempt-protocol flat bidirectional sandbox protocol", () => {
  it("stages flat events, scans sorted by seq then event_id, ignores unrelated files, and consumes safely", () => {
    withAttemptFixture(({ attemptDir, attemptIdentity }) => {
      // Unrelated files and worker-created subdirectories must be ignored without recursion.
      writeFileSync(join(attemptDir, "reply.json"), '{"text":"legacy"}\n', { mode: 0o600 });
      writeFileSync(join(attemptDir, "notes.txt"), "scratch", { mode: 0o600 });
      writeFileSync(join(attemptDir, "ev.evt_temp11.1234.tmp"), "in-flight", { mode: 0o600 });
      mkdirSync(join(attemptDir, "events"), { mode: 0o700 });
      writeFileSync(join(attemptDir, "events", "ev.nested01.json"), "{}", { mode: 0o600 });

      const e3 = stageWorkerEvent(attemptDir, null, {
        event_id: "evt_done03", seq: 2, kind: "done", text: "Completed changes", diff_summary: "2 files changed",
      });
      const e2 = stageWorkerEvent(attemptDir, attemptIdentity, {
        protocol_version: 1, event_id: "evt_beta02", seq: 1, kind: "question",
        text: "Pick strategy", choices: ["  Fast  ", "Safe"], allow_text: true,
      });
      const e1 = stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: "evt_alph01", seq: 1, kind: "escalation", text: "Need review",
      });

      expect(lstatSync(e1.filePath).mode & 0o777).toBe(0o600);
      expect(e2.event.choices).toEqual(["Fast", "Safe"]);
      expect(Object.isFrozen(e2.event)).toBe(true);
      expect(Object.isFrozen(e2.event.choices)).toBe(true);

      const scanned = scanWorkerEvents(attemptDir, attemptIdentity);
      expect(scanned.rejected).toEqual([]);
      expect(scanned.events.map((item) => ({ id: item.event.event_id, seq: item.event.seq, kind: item.event.kind }))).toEqual([
        { id: "evt_alph01", seq: 1, kind: "escalation" },
        { id: "evt_beta02", seq: 1, kind: "question" },
        { id: "evt_done03", seq: 2, kind: "done" },
      ]);

      const first = scanned.events[0]!;
      expect(consumeWorkerEventFile(attemptDir, attemptIdentity, first.fileName, first.fileIdentity)).toBe(true);
      expect(existsSync(first.filePath)).toBe(false);
      // Idempotent second consume returns false.
      expect(consumeWorkerEventFile(attemptDir, attemptIdentity, first.fileName, first.fileIdentity)).toBe(false);

      // Replacing an event file invalidates the previous fileIdentity so consume does not delete the newer file.
      const second = scanned.events[1]!;
      stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: second.event.event_id, seq: 3, kind: "question", text: "Updated prompt",
      });
      expect(consumeWorkerEventFile(attemptDir, attemptIdentity, second.fileName, second.fileIdentity)).toBe(false);
      expect(existsSync(second.filePath)).toBe(true);
      expect(existsSync(e3.filePath)).toBe(true);
    });
  });

  it("writes and reads answers using worker event_id with idempotent overwrite", () => {
    withAttemptFixture(({ attemptDir, attemptIdentity }) => {
      const eventId = "q_choice01";
      expect(readWorkerAnswer(attemptDir, null, eventId)).toBeNull();

      const first = writeWorkerAnswer(attemptDir, attemptIdentity, {
        event_id: eventId,
        status: "answered",
        choice: "Option A",
        text: "Proceed with option A",
        answered_by: "human",
        answered_at: 1_700_000_000_000,
      });
      expect(first.filePath).toBe(join(attemptDir, answerFileName(eventId)));
      expect(lstatSync(first.filePath).mode & 0o777).toBe(0o600);
      expect(readWorkerAnswer(attemptDir, null, eventId)).toEqual(first.answer);

      // Idempotent overwrite replaces the answer file atomically.
      const second = writeWorkerAnswer(attemptDir, attemptIdentity, {
        protocol_version: 1,
        event_id: eventId,
        status: "dismissed",
        reason: "Superseded by done event",
        answered_at: 1_700_000_005_000,
      });
      expect(readWorkerAnswer(attemptDir, attemptIdentity, eventId)).toEqual(second.answer);
      expect(readdirSync(attemptDir)).toEqual([answerFileName(eventId)]);
    });
  });

  it("applies DLP redaction on both outbound writes and inbound reads", () => {
    withAttemptFixture(({ attemptDir, attemptIdentity }) => {
      const secrets = ["corp-custom-secret-99"];
      const staged = stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: "evt_dlp001",
        seq: 1,
        kind: "question",
        text: "Found token=inline-secret-value and corp-custom-secret-99",
        choices: ["Use hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"],
        diff_summary: "api_key=another-secret-val",
      }, secrets);

      const onDiskEvent = readFileSync(staged.filePath, "utf8");
      for (const secret of ["inline-secret-value", "corp-custom-secret-99", "hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234", "another-secret-val"]) {
        expect(onDiskEvent).not.toContain(secret);
      }
      expect(staged.event.text).toContain("[REDACTED]");

      // Direct unredacted event file is still redacted on inbound scan.
      const rawEventPath = join(attemptDir, eventFileName("evt_dlp002"));
      writeFileSync(rawEventPath, JSON.stringify({
        protocol_version: 1,
        event_id: "evt_dlp002",
        seq: 2,
        kind: "done",
        text: "Leaked sk-ant-api03-1234567890abcdefghij and corp-custom-secret-99",
      }) + "\n", { mode: 0o600 });
      chmodSync(rawEventPath, 0o600);

      const scanned = scanWorkerEvents(attemptDir, attemptIdentity, { secrets });
      const inbound = scanned.events.find((e) => e.event.event_id === "evt_dlp002")!;
      expect(inbound.event.text).not.toContain("sk-ant-api03");
      expect(inbound.event.text).not.toContain("corp-custom-secret-99");
      expect(inbound.event.text).toContain("[REDACTED]");

      // Answer outbound + inbound redaction.
      const written = writeWorkerAnswer(attemptDir, attemptIdentity, {
        event_id: "evt_dlp001",
        status: "answered",
        choice: "Allow corp-custom-secret-99",
        text: "Use password=super-secret-pass",
        answered_by: "admin token=abc12345",
        answered_at: 1000,
      }, secrets);
      const onDiskAnswer = readFileSync(written.filePath, "utf8");
      expect(onDiskAnswer).not.toContain("corp-custom-secret-99");
      expect(onDiskAnswer).not.toContain("super-secret-pass");
      expect(onDiskAnswer).not.toContain("abc12345");

      const rawAnswerPath = join(attemptDir, answerFileName("evt_dlp002"));
      writeFileSync(rawAnswerPath, JSON.stringify({
        protocol_version: 1,
        event_id: "evt_dlp002",
        status: "rejected",
        reason: "Saw corp-custom-secret-99",
        answered_at: 2000,
      }) + "\n", { mode: 0o600 });
      chmodSync(rawAnswerPath, 0o600);
      const inboundAnswer = readWorkerAnswer(attemptDir, attemptIdentity, "evt_dlp002", secrets)!;
      expect(inboundAnswer.reason).toBe("Saw [REDACTED]");
    });
  });

  it("rejects oversized files (>64 KiB), invalid event_ids, disallowed kinds, extra keys, and >50 event scans", () => {
    withAttemptFixture(({ attemptDir, attemptIdentity }) => {
      // Oversized combined payload (>64 KiB) and multi-byte UTF-8 (>64 KiB while <60k code units) rejected on stage.
      expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: "evt_size01",
        seq: 1,
        kind: "done",
        text: "a".repeat(50_000),
        diff_summary: "b".repeat(20_000),
      })).toThrow(/limit/i);
      expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: "evt_size02",
        seq: 1,
        kind: "done",
        text: "中".repeat(25_000),
      })).toThrow(/limit/i);
      expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
        protocol_version: 2 as unknown as 1,
        event_id: "evt_ver001",
        seq: 1,
        kind: "done",
        text: "bad version",
      })).toThrow();

      // Invalid event_ids rejected.
      for (const badId of ["short", "../escape01", "has.dot12", "bad space1", "a".repeat(65)]) {
        expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
          event_id: badId, seq: 1, kind: "done", text: "ok",
        })).toThrow();
        expect(() => readWorkerAnswer(attemptDir, attemptIdentity, badId)).toThrow();
      }

      // Disallowed daemon-only kinds and forged storage fields rejected.
      for (const badKind of ["keep", "answer", "audit_late"]) {
        expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
          event_id: "evt_kind01", seq: 1, kind: badKind as "done", text: "forged",
        })).toThrow();
      }
      expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: "evt_extr01", seq: 1, kind: "done", text: "ok", run_id: "forged",
      } as unknown as Parameters<typeof stageWorkerEvent>[2])).toThrow();

      // Raw disk violations rejected during scan.
      const hugePath = join(attemptDir, eventFileName("evt_huge01"));
      writeFileSync(hugePath, JSON.stringify({
        protocol_version: 1, event_id: "evt_huge01", seq: 1, kind: "done", text: "x".repeat(MAX_EVENT_FILE_BYTES),
      }), { mode: 0o600 });
      chmodSync(hugePath, 0o600);

      const keepPath = join(attemptDir, eventFileName("evt_keep01"));
      writeFileSync(keepPath, JSON.stringify({
        protocol_version: 1, event_id: "evt_keep01", seq: 2, kind: "keep", text: "forged keep",
      }), { mode: 0o600 });
      chmodSync(keepPath, 0o600);

      const mismatchPath = join(attemptDir, eventFileName("evt_name01"));
      writeFileSync(mismatchPath, JSON.stringify({
        protocol_version: 1, event_id: "evt_body02", seq: 3, kind: "done", text: "mismatched id",
      }), { mode: 0o600 });
      chmodSync(mismatchPath, 0o600);

      const badNamePath = join(attemptDir, "ev.bad.json");
      writeFileSync(badNamePath, "{}", { mode: 0o600 });
      chmodSync(badNamePath, 0o600);

      const scanned = scanWorkerEvents(attemptDir, attemptIdentity);
      expect(scanned.events).toEqual([]);
      expect(scanned.rejected.map((r) => [r.fileName, r.code])).toEqual([
        ["ev.bad.json", "invalid_event_id"],
        ["ev.evt_huge01.json", "too_large"],
        ["ev.evt_keep01.json", "invalid_schema"],
        ["ev.evt_name01.json", "event_id_mismatch"],
      ]);

      // Failed rename into an existing directory cleans up its temp file.
      const dirCollision = join(attemptDir, eventFileName("evt_dir001"));
      mkdirSync(dirCollision, { mode: 0o700 });
      expect(() => stageWorkerEvent(attemptDir, attemptIdentity, {
        event_id: "evt_dir001", seq: 1, kind: "done", text: "collide",
      })).toThrow();
      expect(readdirSync(attemptDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });

    // Attempt event scan limit (50) enforcement.
    withAttemptFixture(({ attemptDir, attemptIdentity }) => {
      for (let i = 1; i <= MAX_EVENTS_PER_ATTEMPT + 2; i += 1) {
        const id = `evt_${String(i).padStart(4, "0")}`;
        stageWorkerEvent(attemptDir, attemptIdentity, {
          event_id: id, seq: i, kind: "done", text: `event ${i}`,
        });
      }
      const scanned = scanWorkerEvents(attemptDir, attemptIdentity);
      expect(scanned.events).toHaveLength(MAX_EVENTS_PER_ATTEMPT);
      expect(scanned.rejected).toHaveLength(2);
      expect(scanned.rejected.every((r) => r.code === "limit_exceeded")).toBe(true);
    });
  });

  it("blocks symlink attacks on ev.<id>.json (scan & consume) and replaces only the symlink on answer.<id>.json", () => {
    withAttemptFixture(({ attemptDir, attemptIdentity, outsideDir }) => {
      // 1. Worker plants ev.<id>.json symlink pointing to an external 0600 file containing valid event JSON.
      const externalSecretPath = join(outsideDir, "external-secret.json");
      const externalPayload = JSON.stringify({
        protocol_version: 1,
        event_id: "evt_sym001",
        seq: 1,
        kind: "done",
        text: "TOP-SECRET-OUTSIDE-CONTENT",
      }) + "\n";
      writeFileSync(externalSecretPath, externalPayload, { mode: 0o600 });
      chmodSync(externalSecretPath, 0o600);
      const externalTargetId = fileIdentity(lstatSync(externalSecretPath, { bigint: true }));

      const evSymlinkName = eventFileName("evt_sym001");
      const evSymlinkPath = join(attemptDir, evSymlinkName);
      symlinkSync(externalSecretPath, evSymlinkPath);
      const evSymlinkId = fileIdentity(lstatSync(evSymlinkPath, { bigint: true }));

      // Also plant a dangling symlink to ensure O_NOFOLLOW rejects it without treating it as missing.
      symlinkSync(join(outsideDir, "nonexistent.json"), join(attemptDir, eventFileName("evt_dang01")));

      const scanned = scanWorkerEvents(attemptDir, attemptIdentity);
      expect(scanned.events).toEqual([]);
      expect(scanned.rejected.map((r) => [r.fileName, r.code])).toEqual([
        ["ev.evt_dang01.json", "symlink"],
        ["ev.evt_sym001.json", "symlink"],
      ]);

      // Neither external target identity nor symlink identity can persuade consumeWorkerEventFile to unlink through a symlink.
      expect(() => consumeWorkerEventFile(attemptDir, attemptIdentity, evSymlinkName, externalTargetId)).toThrow(/symlink|symbolic/i);
      expect(() => consumeWorkerEventFile(attemptDir, attemptIdentity, evSymlinkName, evSymlinkId)).toThrow(/symlink|symbolic/i);
      expect(existsSync(externalSecretPath)).toBe(true);
      expect(readFileSync(externalSecretPath, "utf8")).toBe(externalPayload);

      // 2. Worker plants answer.<id>.json symlink pointing to an external protected file.
      const protectedOutside = join(outsideDir, "protected.txt");
      const originalSentinel = "DO-NOT-MODIFY-EXTERNAL-TARGET\n";
      writeFileSync(protectedOutside, originalSentinel, { mode: 0o600 });
      chmodSync(protectedOutside, 0o600);
      const protectedIdBefore = fileIdentity(lstatSync(protectedOutside, { bigint: true }));

      const answerEventId = "q_symans01";
      const answerLinkPath = join(attemptDir, answerFileName(answerEventId));
      symlinkSync(protectedOutside, answerLinkPath);

      const written = writeWorkerAnswer(attemptDir, attemptIdentity, {
        event_id: answerEventId,
        status: "answered",
        choice: "Approve",
        answered_at: 1_700_000_000_001,
      });
      // Target in attemptDir is now a regular 0600 file, NOT a symlink.
      const answerStat = lstatSync(written.filePath);
      expect(answerStat.isSymbolicLink()).toBe(false);
      expect(answerStat.isFile()).toBe(true);
      expect(answerStat.mode & 0o777).toBe(0o600);
      expect(readWorkerAnswer(attemptDir, attemptIdentity, answerEventId)).toEqual(written.answer);
      // External file is completely untouched (same content, same inode/identity).
      expect(readFileSync(protectedOutside, "utf8")).toBe(originalSentinel);
      expect(fileIdentity(lstatSync(protectedOutside, { bigint: true }))).toBe(protectedIdBefore);

      // 3. Worker-side readWorkerAnswer rejects an answer symlink too.
      const forgedAnswer = join(outsideDir, "forged-answer.json");
      writeFileSync(forgedAnswer, JSON.stringify({
        protocol_version: 1, event_id: "q_symrd001", status: "answered", choice: "Forcibly approved", answered_at: 10,
      }) + "\n", { mode: 0o600 });
      chmodSync(forgedAnswer, 0o600);
      symlinkSync(forgedAnswer, join(attemptDir, answerFileName("q_symrd001")));
      expect(() => readWorkerAnswer(attemptDir, null, "q_symrd001")).toThrow(/symlink/i);

      // 4. Symlinked attemptDir itself is rejected.
      const fakeAttemptLink = join(outsideDir, "attempt-link");
      symlinkSync(attemptDir, fakeAttemptLink);
      expect(() => assertAttemptDirectory(fakeAttemptLink)).toThrow(/private attempt directory/i);
    });
  });

  it("rejects hardlinks (nlink > 1), non-0600 files, and swapped attemptDir identity", () => {
    withAttemptFixture(({ attemptDir, attemptIdentity, outsideDir }) => {
      // Hardlink attack on event file.
      const externalFile = join(outsideDir, "linked-event.json");
      const content = JSON.stringify({
        protocol_version: 1, event_id: "evt_hlnk01", seq: 1, kind: "done", text: "hardlinked",
      }) + "\n";
      writeFileSync(externalFile, content, { mode: 0o600 });
      chmodSync(externalFile, 0o600);
      const hardlinkName = eventFileName("evt_hlnk01");
      const hardlinkPath = join(attemptDir, hardlinkName);
      linkSync(externalFile, hardlinkPath);
      const hardlinkId = fileIdentity(lstatSync(hardlinkPath, { bigint: true }));

      // Non-0600 file attack.
      const loosePath = join(attemptDir, eventFileName("evt_mode01"));
      writeFileSync(loosePath, JSON.stringify({
        protocol_version: 1, event_id: "evt_mode01", seq: 2, kind: "done", text: "world readable",
      }) + "\n", { mode: 0o644 });
      chmodSync(loosePath, 0o644);

      const scanned = scanWorkerEvents(attemptDir, attemptIdentity);
      expect(scanned.events).toEqual([]);
      expect(scanned.rejected.map((r) => [r.fileName, r.code])).toEqual([
        ["ev.evt_hlnk01.json", "hardlink"],
        ["ev.evt_mode01.json", "invalid_mode"],
      ]);
      expect(() => consumeWorkerEventFile(attemptDir, attemptIdentity, hardlinkName, hardlinkId)).toThrow(/non-private/i);
      expect(existsSync(externalFile)).toBe(true);

      // Hardlink attack on answer file.
      const externalAnswer = join(outsideDir, "linked-answer.json");
      writeFileSync(externalAnswer, JSON.stringify({
        protocol_version: 1, event_id: "q_hlnka001", status: "answered", choice: "A", answered_at: 1,
      }) + "\n", { mode: 0o600 });
      chmodSync(externalAnswer, 0o600);
      linkSync(externalAnswer, join(attemptDir, answerFileName("q_hlnka001")));
      expect(() => readWorkerAnswer(attemptDir, null, "q_hlnka001")).toThrow(/hardlink/i);

      // Non-0700 attemptDir is rejected.
      chmodSync(attemptDir, 0o755);
      expect(() => assertAttemptDirectory(attemptDir, attemptIdentity)).toThrow(/private attempt directory/i);
      chmodSync(attemptDir, 0o700);

      // Swapped attemptDir identity (new dev:ino:birthtimeNs at the same path).
      renameSync(attemptDir, attemptDir + "-original");
      mkdirSync(attemptDir, { mode: 0o700 });
      chmodSync(attemptDir, 0o700);
      const stagedInReplacement = stageWorkerEvent(attemptDir, null, {
        event_id: "evt_swap01", seq: 1, kind: "done", text: "from swapped dir",
      });
      const replacementFileId = fileIdentity(lstatSync(stagedInReplacement.filePath, { bigint: true }));

      expect(() => assertAttemptDirectory(attemptDir, attemptIdentity)).toThrow(/identity|changed/i);
      expect(() => scanWorkerEvents(attemptDir, attemptIdentity)).toThrow(/identity|changed/i);
      expect(() => consumeWorkerEventFile(attemptDir, attemptIdentity, eventFileName("evt_swap01"), replacementFileId)).toThrow(/identity|changed/i);
      expect(() => writeWorkerAnswer(attemptDir, attemptIdentity, {
        event_id: "evt_swap01", status: "answered", choice: "yes", answered_at: 10,
      })).toThrow(/identity|changed/i);
      expect(() => readWorkerAnswer(attemptDir, attemptIdentity, "evt_swap01")).toThrow(/identity|changed/i);
    });
  });

  it("formats self-contained single-line PTY wake prompts with control-char stripping and DLP redaction", () => {
    const prompt = formatPtyAnswerPrompt(
      "q_pty00001",
      {
        event_id: "q_pty00001",
        status: "answered",
        choice: "\x1b[31mDeploy\x1b[0m\r\nrm -rf /",
        text: "Use \x1b]0;evil-title\x07token=inline-pty-secret and \x9b2Jsk-ant-\x1b[0mapi03-1234567890abcdefghij\u202e\x00\x07\nnext line custom-pty-secret",
        answered_by: "human\r\nadmin",
        answered_at: 1_700_000_000_000,
      },
      ["custom-pty-secret"],
    );

    expect(prompt).toContain("[Herdr answer event=q_pty00001 status=answered]");
    expect(prompt).toContain("choice: Deploy rm -rf /");
    expect(prompt).toContain("hc-bot reply read-answer q_pty00001");
    expect(prompt).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u);
    expect(prompt).not.toContain("inline-pty-secret");
    expect(prompt).not.toContain("sk-ant-");
    expect(prompt).not.toContain("1234567890abcdefghij");
    expect(prompt).not.toContain("custom-pty-secret");
    expect(prompt).toContain("[REDACTED]");

    // Truncates oversized text while preserving fallback command.
    const longPrompt = formatPtyAnswerPrompt("q_pty00002", {
      event_id: "q_pty00002",
      status: "answered",
      text: "word ".repeat(1_000),
      answered_at: 1_700_000_000_000,
    });
    expect(longPrompt).toContain("... (truncated)");
    expect(longPrompt).toContain("hc-bot reply read-answer q_pty00002");

    // Rejects event_id mismatch.
    expect(() => formatPtyAnswerPrompt("q_pty00001", {
      event_id: "q_pty99999",
      status: "answered",
      text: "wrong target",
      answered_at: 1,
    })).toThrow(/match/i);
  });
});
