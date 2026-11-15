/**
 * Regression tests for `periodicallyPersistMessages` (lib/chat/persist-interval.ts).
 *
 * Covers the "not all tools were shown after a refresh" class of bugs: the
 * persisted assistant message must contain EVERY tool call that streamed,
 * even edge cases like an invalid tool call whose `tool-input-error` chunk
 * arrives without a preceding `tool-input-start`, and it must never persist
 * half-formed parts (`input-streaming` with no input yet) that would render
 * as permanently-stuck loading cards.
 *
 * Run with: `npm test` (npx tsx scripts/test-persist-interval.ts)
 */
import assert from "node:assert/strict";
import type { UIMessage, UIMessageChunk } from "ai";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import * as schema from "../db/schema";
import { periodicallyPersistMessages } from "../lib/chat/persist-interval";
import {
  formatRequestCompletionTime,
  formatRequestDuration,
  localDateKey,
  messageRequestTiming,
  REQUEST_DURATION_PART,
} from "../lib/chat/request-duration";

import {
  isWorkSummary,
  latestWorkActivity,
  partitionWorkText,
  workReplayPrefix,
  prepareWorkReplay,
  WORK_ACTIVITY_PART,
  WORK_SUMMARY_METADATA,
} from "../lib/chat/work-activity";

// ── Helpers ──────────────────────────────────────────────────────────

function makeDb() {
  const sqlite = new Database(":memory:");
  // Mirrors db/schema.ts `messages` table (only the columns drizzle touches).
  sqlite.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ui_id TEXT NOT NULL,
      conversation_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      parts TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      order_index INTEGER NOT NULL,
      UNIQUE (conversation_id, ui_id)
    );
  `);
  return drizzle(sqlite, { schema });
}

type TestDb = ReturnType<typeof makeDb>;

function streamFrom(chunks: Array<Record<string, unknown>>): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(c as unknown as UIMessageChunk);
      }
      controller.close();
    },
  });
}

async function persistedMessage(db: TestDb, conversationId: number, uiId: string) {
  const rows = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.conversationId, conversationId))
    .all();
  const row = rows.find((r) => r.uiId === uiId);
  assert.ok(row, `expected persisted message ${uiId}`);
  // The `parts` column is drizzle json-mode — already parsed.
  return row.parts as unknown as Array<Record<string, unknown>>;
}

function toolPart(name: string) {
  return (p: Record<string, unknown>) =>
    typeof p.type === "string" && p.type === `tool-${name}`;
}

let passed = 0;
async function okAsync(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function main() {
  console.log("\nperiodicallyPersistMessages — tool parts survive persistence");

  // 1. A realistic multi-tool, multi-step stream: every tool call that
  //    streamed must be present in the final persisted message, in order,
  //    with its output attached.
  await okAsync("persists every tool call from a multi-step stream", async () => {
    const db = makeDb();
    const conv = 1;
    const chunks: Array<Record<string, unknown>> = [
      { type: "start", messageId: "msg-1" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Let me look" },
      { type: "text-end", id: "t1" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "read_file" },
      { type: "tool-input-available", toolCallId: "c1", toolName: "read_file", input: { path: "a.ts" } },
      { type: "tool-input-start", toolCallId: "c2", toolName: "search_files" },
      { type: "tool-input-available", toolCallId: "c2", toolName: "search_files", input: { query: "foo" } },
      { type: "tool-output-available", toolCallId: "c1", output: { content: "..." } },
      { type: "tool-output-available", toolCallId: "c2", output: { matches: [] } },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "tool-input-start", toolCallId: "c3", toolName: "write_file" },
      { type: "tool-input-available", toolCallId: "c3", toolName: "write_file", input: { path: "b.ts", content: "x" } },
      { type: "tool-output-available", toolCallId: "c3", output: { ok: true } },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "t2" },
      { type: "text-delta", id: "t2", delta: "Done." },
      { type: "text-end", id: "t2" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ];

    const original = [{ id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "build it" }] }];
    await periodicallyPersistMessages(
      conv,
      original,
      streamFrom(chunks),
      undefined,
      undefined,
      db,
    );

    const parts = await persistedMessage(db, conv, "msg-1");
    const tools = parts.filter((p) => typeof p.type === "string" && p.type.startsWith("tool-"));
    assert.deepEqual(
      tools.map((t) => t.type),
      ["tool-read_file", "tool-search_files", "tool-write_file"],
    );
    for (const t of tools) {
      assert.equal(t.state, "output-available", `${t.type} must have its output`);
    }
    // Text from BOTH steps is present.
    const text = parts.filter((p) => p.type === "text").map((p) => p.text).join(" ");
    assert.ok(text.includes("Let me look"));
    assert.ok(text.includes("Done."));
  });

  // 2. An invalid tool call surfaces as `tool-input-error` WITHOUT a
  //    preceding `tool-input-start` — it must still be persisted (this was
  //    silently dropped before the fix, losing the call after a refresh).
  await okAsync("persists an invalid tool call (tool-input-error, no input-start)", async () => {
    const db = makeDb();
    const conv = 2;
    const chunks: Array<Record<string, unknown>> = [
      { type: "start", messageId: "msg-2" },
      { type: "start-step" },
      {
        type: "tool-input-error",
        toolCallId: "bad1",
        toolName: "load_tool_groups",
        input: { groups: "fs_write" },
        errorText: "Invalid arguments",
      },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ];

    await periodicallyPersistMessages(
      conv,
      [{ id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }],
      streamFrom(chunks),
      undefined,
      undefined,
      db,
    );

    const parts = await persistedMessage(db, conv, "msg-2");
    const bad = parts.find(toolPart("load_tool_groups"));
    assert.ok(bad, "invalid tool call must be persisted");
    assert.equal(bad.state, "output-error");
    assert.equal(bad.errorText, "Invalid arguments");
  });

  // 3. A tool output arriving without ANY recorded input (resumed/replayed
  //    stream edge case) is still persisted rather than dropped.
  await okAsync("persists a tool output that arrives without a prior input chunk", async () => {
    const db = makeDb();
    const conv = 3;
    const chunks: Array<Record<string, unknown>> = [
      { type: "start", messageId: "msg-3" },
      { type: "start-step" },
      { type: "tool-output-available", toolCallId: "orphan1", output: { ok: true } },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ];

    await periodicallyPersistMessages(
      conv,
      [{ id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }],
      streamFrom(chunks),
      undefined,
      undefined,
      db,
    );

    const parts = await persistedMessage(db, conv, "msg-3");
    const orphan = parts.find((p) => p.toolCallId === "orphan1");
    assert.ok(orphan, "orphaned tool output must be persisted");
    assert.equal(orphan.state, "output-available");
  });

  // 4. A snapshot that lands between `tool-input-start` and
  //    `tool-input-available` must never persist the half-formed part
  //    (no input → renders as a permanently-stuck loading card).
  await okAsync("never persists a part stuck at input-streaming (no input)", async () => {
    const db = makeDb();
    const conv = 4;
    const chunks: Array<Record<string, unknown>> = [
      { type: "start", messageId: "msg-4" },
      { type: "start-step" },
      // Deliberately ends before tool-input-available ever arrives.
      { type: "tool-input-start", toolCallId: "ghost1", toolName: "read_file" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ];

    await periodicallyPersistMessages(
      conv,
      [{ id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }],
      streamFrom(chunks),
      undefined,
      undefined,
      db,
    );

    const parts = await persistedMessage(db, conv, "msg-4");
    assert.ok(
      !parts.some((p) => p.toolCallId === "ghost1"),
      "half-formed tool part must not be persisted",
    );
  });

  // 5. Re-running the same response id (resume/continuation) upserts the
  //    same row instead of duplicating it.
  await okAsync("resume upserts the same row (no duplicate messages)", async () => {
    const db = makeDb();
    const conv = 5;
    const base = { type: "start" as const, messageId: "msg-5" };
    const original = [{ id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }];

    await periodicallyPersistMessages(
      conv,
      original,
      streamFrom([
        { ...base },
        { type: "start-step" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "partial" },
        { type: "text-end", id: "t1" },
        { type: "finish-step" },
        { type: "finish", finishReason: "tool-calls" },
      ]),
      undefined,
      undefined,
      db,
    );
    await periodicallyPersistMessages(
      conv,
      original,
      streamFrom([
        { ...base },
        { type: "start-step" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "partial" },
        { type: "text-delta", id: "t1", delta: " + complete" },
        { type: "text-end", id: "t1" },
        { type: "tool-input-start", toolCallId: "c1", toolName: "web_fetch" },
        { type: "tool-input-available", toolCallId: "c1", toolName: "web_fetch", input: { url: "https://x" } },
        { type: "tool-output-available", toolCallId: "c1", output: { html: "<p>x</p>" } },
        { type: "finish-step" },
        { type: "finish", finishReason: "stop" },
      ]),
      undefined,
      undefined,
      db,
    );

    const rows = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, conv))
      .all();
    assert.equal(rows.length, 1, "continuation must upsert, not duplicate");
    const parts = rows[0].parts as unknown as Array<Record<string, unknown>>;
    const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("");
    assert.ok(text.includes("complete"), "continuation text must merge into the same row");
    assert.ok(parts.some(toolPart("web_fetch")), "continuation tools must be present");
  });

  await okAsync("persists total request time and formats it after reload", async () => {
    const db = makeDb();
    const completedAt = new Date(2026, 8, 24, 16, 56).toISOString();
    await periodicallyPersistMessages(
      6,
      [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
      streamFrom([
        { type: "start", messageId: "msg-6" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hello" },
        { type: "text-end", id: "t1" },
        { type: REQUEST_DURATION_PART, data: { durationMs: 4_330_000, completedAt } },
        { type: "finish", finishReason: "stop" },
      ]),
      undefined,
      undefined,
      db,
    );

    const parts = await persistedMessage(db, 6, "msg-6") as UIMessage["parts"];
    assert.deepEqual(messageRequestTiming(parts), { durationMs: 4_330_000, completedAt });
    assert.equal(formatRequestDuration(31_000), "31s");
    assert.equal(formatRequestDuration(83_000), "1m 23s");
    assert.equal(formatRequestDuration(4_330_000), "1h 12m 10s");
    assert.equal(formatRequestCompletionTime(completedAt, localDateKey(new Date(2026, 8, 24))), "4:56 PM");
    assert.equal(formatRequestCompletionTime(completedAt, localDateKey(new Date(2026, 8, 25))), "Thursday 4:56 PM");
    const wednesday = new Date(2026, 8, 23, 21, 10).toISOString();
    assert.equal(formatRequestCompletionTime(wednesday, localDateKey(new Date(2026, 8, 24))), "Wednesday 9:10 PM");
  });

  await okAsync("retains ordered, deduplicated activity across a resumed run", async () => {
    const db = makeDb();
    const start = { type: "start", messageId: "msg-7" };
    const attempt = (id: string, status: string, endedAt?: number) => ({
      type: WORK_ACTIVITY_PART,
      id,
      data: { runId: "run-7", startedAt: 1_000, status, endedAt },
    });
    const first = [
      start,
      attempt("attempt-1", "running"),
      { type: "reasoning-start", id: "r1", providerMetadata: WORK_SUMMARY_METADATA },
      { type: "reasoning-delta", id: "r1", delta: "Checking " },
      { type: "reasoning-delta", id: "r1", delta: "the available sources." },
      { type: "reasoning-end", id: "r1" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "web_search" },
      { type: "tool-input-start", toolCallId: "c1", toolName: "web_search" },
      attempt("attempt-1", "continuing"),
      { type: "finish", finishReason: "length" },
    ];
    await periodicallyPersistMessages(7, [], streamFrom(first), undefined, undefined, db);
    const saved = await persistedMessage(db, 7, "msg-7") as UIMessage["parts"];
    assert.deepEqual(saved.map((part) => part.type), [WORK_ACTIVITY_PART, "reasoning", "tool-web_search"]);
    assert.equal(saved.find(isWorkSummary)?.text, "Checking the available sources.");
    assert.equal(latestWorkActivity(saved)?.data.status, "continuing");

    const second = [
      start,
      attempt("attempt-2", "running"),
      { type: "tool-input-start", toolCallId: "c2", toolName: "web_fetch" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Partial result" },
      attempt("attempt-2", "cancelled", 8_000),
      { type: "abort" },
    ];
    await periodicallyPersistMessages(
      7,
      [{ id: "msg-7", role: "assistant", parts: saved }],
      streamFrom(second),
      undefined,
      undefined,
      db,
    );
    const final = await persistedMessage(db, 7, "msg-7") as UIMessage["parts"];
    assert.deepEqual(workReplayPrefix(final, "attempt-2"), saved);
    assert.equal(latestWorkActivity(final)?.data.status, "cancelled");
    assert.equal(latestWorkActivity(final)?.data.endedAt, 8_000);
    assert.ok(final.some((part) => part.type === "text" && part.text === "Partial result"));
  });

  await okAsync("moves saved multi-sentence search narration into work activity", async () => {
    const db = makeDb();
    const narration = "I'll research the project thoroughly. Since the records are incomplete, I'll focus on official sources. Let me search for public mentions.";
    const mixedProse = "I'll check the archive. The project launched in May. Let me search for more details.";
    const answer = "I'll check again when new records are published.";
    await periodicallyPersistMessages(8, [], streamFrom([
      { type: "start", messageId: "msg-8" },
      { type: "start-step" },
      { type: "text-start", id: "narration" },
      { type: "text-delta", id: "narration", delta: narration },
      { type: "text-end", id: "narration" },
      { type: "text-start", id: "mixed" },
      { type: "text-delta", id: "mixed", delta: mixedProse },
      { type: "text-end", id: "mixed" },
      { type: "tool-input-available", toolCallId: "search", toolName: "web_search", input: {} },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: answer },
      { type: "text-end", id: "answer" },
      { type: "finish", finishReason: "stop" },
    ]), undefined, undefined, db);

    const saved = await persistedMessage(db, 8, "msg-8") as UIMessage["parts"];
    const { answerParts, activityParts } = partitionWorkText(saved);
    assert.deepEqual(answerParts.flatMap((part) => part.type === "text" ? [part.text] : []), [mixedProse, answer]);
    assert.deepEqual(activityParts.filter(isWorkSummary).map((part) => part.text), [narration]);
  });

  await okAsync("seeds a fresh question reply after the saved answers", async () => {
    const history: UIMessage[] = [
      { id: "questions", role: "assistant", parts: [{ type: "text", text: "Please answer." }] },
      { id: "answers", role: "user", parts: [{ type: "text", text: "My answers." }] },
    ];
    assert.deepEqual(prepareWorkReplay(history, "reply", "new-stream"), [
      ...history, { id: "reply", role: "assistant", parts: [] },
    ]);
    assert.deepEqual(prepareWorkReplay(history.slice(0, 1), "reply", "new-stream").at(-1)?.parts, []);
  });

  console.log(`\n✅ All ${passed} persistence tests passed.`);
}

main().catch((err) => {
  console.error("\n❌ Test run failed:", err);
  process.exit(1);
});
