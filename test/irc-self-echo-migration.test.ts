import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type Database from "better-sqlite3";
import type { Logger } from "../src/observability/index.js";
import { LATEST_SCHEMA_VERSION, Storage } from "../src/storage/index.js";
import type { CanonicalChatEvent } from "../src/types.js";

// v34→v35 (spec MEDIA-HOSTING §8.2): IRC self-echoes stored as role "user" are
// deleted where they duplicate an assistant row (references moved to the twin)
// and converted to assistant rows where they have no twin.

const IRC_TK = "irc:acc:room:#general";
const SELF = { id: "irc.example.net/bot", username: "bot", isSelf: true };

function ev(id: string, externalId: string | undefined, over: Partial<CanonicalChatEvent> = {}): CanonicalChatEvent {
  return {
    id,
    externalId,
    timelineKey: IRC_TK,
    provider: "irc",
    role: "user",
    sender: SELF,
    body: "text",
    timestamp: 1_000,
    receivedAt: 1_000,
    ...over,
  };
}

/** A self "user" echo row (the pre-fix IRC shape). */
const selfUser = (id: string, externalId: string, over: Partial<CanonicalChatEvent> = {}) => ev(id, externalId, over);
/** The send row of the same message. */
const send = (id: string, externalId: string, over: Partial<CanonicalChatEvent> = {}) =>
  ev(id, externalId, { role: "assistant", agentSessionId: "s1", ...over });

async function withDb(run: (dbPath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mikuswarm-irc-echo-migration-"));
  try {
    await run(path.join(dir, "test.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function captureLogger(lines: Array<{ message: string; fields?: Record<string, unknown> }>): Logger {
  const logger: Logger = {
    debug: () => {},
    info: (message, fields) => lines.push({ message, fields }),
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return logger;
}

const all = (db: Database.Database, sql: string) => db.prepare(sql).all() as Array<Record<string, unknown>>;
const one = (db: Database.Database, sql: string, ...params: unknown[]) =>
  db.prepare(sql).get(...params) as Record<string, unknown> | undefined;

/** Every table the step touches, for the idempotency comparison. */
function snapshot(db: Database.Database): Record<string, unknown> {
  const tables: Array<[string, string]> = [
    ["timeline_events", "id"],
    ["summary_events", "summary_id, event_id"],
    ["summaries", "id"],
    ["summarization_jobs", "id"],
    ["timeline_compaction_state", "timeline_key"],
    ["agent_sessions", "id"],
    ["decision_evaluations", "id"],
    ["agent_session_branches", "session_id, branch_no"],
    ["session_interjections", "rowid"],
    ["session_audits", "id"],
    ["backfetch_jobs", "id"],
    ["media_assets", "id"],
    ["link_previews", "id"],
    ["reply_contexts", "event_id"],
    ["chat_index", "event_id"],
    ["chat_mentions", "event_id, user_id"],
  ];
  return Object.fromEntries(tables.map(([t, order]) => [t, all(db, `select * from ${t} order by ${order}`)]));
}

test("v34→v35 deletes IRC self-echo twins, remaps every reference, converts orphans, and is idempotent", async () => {
  await withDb(async (dbPath) => {
    {
      const storage = await Storage.open({ databasePath: dbPath });
      const rows: CanonicalChatEvent[] = [
        // Pair 1: twin has no artifacts (the dup's move over).
        send("assistant:s1:m1:0", "m1"),
        selfUser("irc:acc:m1:aaaa", "m1", { receivedAt: 1_100 }),
        // Pair 2: twin has its own artifacts (the dup's are deleted); the dup carries a trigger group.
        send("assistant:s1:m2:0", "m2", { timestamp: 2_000, receivedAt: 2_000 }),
        selfUser("irc:acc:m2:bbbb", "m2", { timestamp: 2_000, receivedAt: 2_100 }),
        // Orphan: a later line of a multi-line send, stored only as a self "user" row.
        selfUser("irc:acc:m3:cccc", "m3", { timestamp: 3_000, receivedAt: 3_000 }),
        // A human on IRC, grouped under pair 1's dup: stays, its group moves.
        ev("irc:acc:u1:dddd", "u1", { sender: { id: "irc.example.net/alice", username: "alice", isSelf: false }, timestamp: 4_000 }),
        // A self "user" twin on Matrix and on Discord: out of scope, untouched.
        ev("assistant:s1:$mx:0", "$mx", { provider: "matrix", timelineKey: "matrix:acc:room:!r", role: "assistant" }),
        ev("matrix:acc:$mx", "$mx", { provider: "matrix", timelineKey: "matrix:acc:room:!r", sender: { id: "@bot:example.org", isSelf: true } }),
        ev("assistant:s1:555:0", "555", { provider: "discord", timelineKey: "discord:acc:room:c", role: "assistant" }),
        ev("discord:acc:555", "555", { provider: "discord", timelineKey: "discord:acc:room:c", sender: { id: "42", isSelf: true } }),
      ];
      for (const row of rows) await storage.appendTimelineEvent(row, "skipped");

      await storage.write((db) => {
        const D1 = "irc:acc:m1:aaaa";
        const T1 = "assistant:s1:m1:0";
        const D2 = "irc:acc:m2:bbbb";
        const T2 = "assistant:s1:m2:0";
        db.prepare(`update timeline_events set trigger_group_id = ? where id = ?`).run(D1, "irc:acc:u1:dddd");
        db.prepare(`update timeline_events set trigger_group_id = 'irc:acc:u0' where id = ?`).run(D2);

        const summary = db.prepare(
          `insert into summaries (id, timeline_key, level, content, earliest_timestamp, latest_timestamp,
             latest_event_id, event_count, token_count, model_id, status, backfill_job_id, generated_at, created_at)
           values (?, ?, 1, 'x', 0, 9000, ?, 2, 10, null, 'complete', null, 0, 0)`,
        );
        summary.run("sum1", IRC_TK, T1);
        summary.run("sum2", IRC_TK, D1);
        const lineage = db.prepare(`insert into summary_events (summary_id, event_id, ordinal) values (?, ?, ?)`);
        lineage.run("sum1", T1, 0);
        lineage.run("sum1", D1, 1); // the summary already lists the twin: dropped
        lineage.run("sum2", D1, 0); // only the dup: remapped
        db.prepare(
          `insert into summarization_jobs (id, timeline_key, level, status, input_start_id, input_end_id, target_token_count, created_at, updated_at)
           values ('job1', ?, 1, 'failed', ?, ?, 100, 0, 0)`,
        ).run(IRC_TK, D1, D2);
        db.prepare(
          `insert into timeline_compaction_state (timeline_key, compact_start_event_id, rich_start_event_id, state_json, timeline_state, context_floor_event_id, updated_at)
           values (?, ?, ?, '{}', 'active', ?, 0)`,
        ).run(IRC_TK, D1, D2, D1);

        const session = db.prepare(
          `insert into agent_sessions (id, timeline_key, status, trigger_event_id, created_at, updated_at) values (?, ?, 'completed', ?, 0, 0)`,
        );
        session.run("s1", IRC_TK, null);
        session.run("s-dup", IRC_TK, D1);
        session.run("s-orphan", IRC_TK, "irc:acc:m3:cccc");
        db.prepare(
          `insert into decision_evaluations (ts, decision_group, point, trigger_event_id, source) values (0, 'g', 'routing', ?, 'model')`,
        ).run(D2);
        db.prepare(
          `insert into agent_session_branches (session_id, branch_no, fork_index, reason, messages_json, created_at, cause_event_id)
           values ('s1', 1, 0, 'late_addition', '[]', 0, ?)`,
        ).run(D1);
        db.prepare(
          `insert into session_interjections (session_id, event_id, kind, body, created_at) values ('s1', ?, 'follow-up', '', 0)`,
        ).run(D2);
        const audit = db.prepare(
          `insert into session_audits (session_id, audit, event_id, status, version, created_at) values ('s1', ?, ?, 'done', 1, 0)`,
        );
        audit.run("send_contract", T1);
        audit.run("send_contract", D1); // the twin already has this audit: dropped
        audit.run("refusal", D1); // remapped
        db.prepare(
          `insert into backfetch_jobs (id, room_id, account_id, timeline_key, target_kind, floor_event_id, oldest_reached_event_id, created_at, updated_at)
           values ('bf1', 'r', 'acc', ?, 'beginning', ?, ?, 0, 0)`,
        ).run(IRC_TK, D1, D2);

        const preview = db.prepare(
          `insert into link_previews (id, event_id, context, url, preview_index, fetch_status, created_at) values (?, ?, 'message', 'https://example.org', 0, 'complete', 0)`,
        );
        const media = db.prepare(
          `insert into media_assets (id, event_id, role, media_type, link_preview_id, created_at) values (?, ?, ?, 'image', ?, 0)`,
        );
        const reply = db.prepare(`insert into reply_contexts (event_id, reply_external_id, created_at) values (?, ?, 0)`);
        preview.run("lp-d1", D1);
        media.run("ma-d1", D1, "attachment", null);
        media.run("ma-d1-lp", D1, "link_preview", "lp-d1");
        reply.run(D1, "q1");
        media.run("ma-t2", T2, "attachment", null);
        media.run("ma-d2", D2, "attachment", null);
        reply.run(T2, "q2");
        reply.run(D2, "q2");

        const index = db.prepare(
          `insert into chat_index (event_id, timeline_key, sender_id, role, timestamp, body, content_sig, indexed_at)
           values (?, ?, 'irc.example.net/bot', 'user', 1000, 'text', 'sig', 0)`,
        );
        index.run(D1, IRC_TK);
        index.run("irc:acc:m3:cccc", IRC_TK);
        db.prepare(`insert into chat_mentions (event_id, user_id) values (?, 'x')`).run(D1);
        db.pragma("user_version = 34");
      });
      storage.close();
    }

    const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const storage = await Storage.open({ databasePath: dbPath, logger: captureLogger(lines) });
    let first: Record<string, unknown>;
    try {
      storage.read((db) => {
        assert.equal(Number(db.pragma("user_version", { simple: true })), LATEST_SCHEMA_VERSION);
        assert.deepEqual(
          all(db, `select id, role from timeline_events order by id`),
          [
            { id: "assistant:s1:$mx:0", role: "assistant" },
            { id: "assistant:s1:555:0", role: "assistant" },
            { id: "assistant:s1:m1:0", role: "assistant" },
            { id: "assistant:s1:m2:0", role: "assistant" },
            { id: "discord:acc:555", role: "user" },
            { id: "irc:acc:m3:cccc", role: "assistant" },
            { id: "irc:acc:u1:dddd", role: "user" },
            { id: "matrix:acc:$mx", role: "user" },
          ],
          "both IRC twins deleted, the orphan converted, Matrix and Discord untouched",
        );

        const orphan = one(db, `select * from timeline_events where id = 'irc:acc:m3:cccc'`)!;
        const orphanJson = JSON.parse(orphan.event_json as string) as CanonicalChatEvent;
        assert.equal(orphanJson.role, "assistant", "event_json.role follows the column");
        assert.equal(orphanJson.sender.isSelf, true);
        assert.equal(orphan.agent_session_id, null, "no session attribution is invented");
        assert.equal(
          one(db, `select trigger_event_id from agent_sessions where id = 's-orphan'`)!.trigger_event_id,
          "irc:acc:m3:cccc",
          "a converted row keeps its id, so its references stand",
        );

        assert.deepEqual(all(db, `select summary_id, event_id from summary_events order by summary_id, ordinal`), [
          { summary_id: "sum1", event_id: "assistant:s1:m1:0" },
          { summary_id: "sum2", event_id: "assistant:s1:m1:0" },
        ]);
        assert.equal(one(db, `select latest_event_id from summaries where id = 'sum2'`)!.latest_event_id, "assistant:s1:m1:0");
        assert.deepEqual(one(db, `select input_start_id, input_end_id from summarization_jobs where id = 'job1'`), {
          input_start_id: "assistant:s1:m1:0",
          input_end_id: "assistant:s1:m2:0",
        });
        assert.deepEqual(
          one(db, `select compact_start_event_id, rich_start_event_id, context_floor_event_id from timeline_compaction_state where timeline_key = ?`, IRC_TK),
          { compact_start_event_id: "assistant:s1:m1:0", rich_start_event_id: "assistant:s1:m2:0", context_floor_event_id: "assistant:s1:m1:0" },
        );
        assert.equal(one(db, `select trigger_event_id from agent_sessions where id = 's-dup'`)!.trigger_event_id, "assistant:s1:m1:0");
        assert.equal(one(db, `select trigger_event_id from decision_evaluations`)!.trigger_event_id, "assistant:s1:m2:0");
        assert.equal(one(db, `select cause_event_id from agent_session_branches`)!.cause_event_id, "assistant:s1:m1:0");
        assert.equal(one(db, `select event_id from session_interjections`)!.event_id, "assistant:s1:m2:0");
        assert.deepEqual(all(db, `select audit, event_id from session_audits order by audit`), [
          { audit: "refusal", event_id: "assistant:s1:m1:0" },
          { audit: "send_contract", event_id: "assistant:s1:m1:0" },
        ]);
        assert.deepEqual(one(db, `select floor_event_id, oldest_reached_event_id from backfetch_jobs`), {
          floor_event_id: "assistant:s1:m1:0",
          oldest_reached_event_id: "assistant:s1:m2:0",
        });
        assert.equal(one(db, `select trigger_group_id from timeline_events where id = 'irc:acc:u1:dddd'`)!.trigger_group_id, "assistant:s1:m1:0");
        assert.equal(one(db, `select trigger_group_id from timeline_events where id = 'assistant:s1:m2:0'`)!.trigger_group_id, "irc:acc:u0", "the dup's own group moves to a twin without one");

        assert.deepEqual(all(db, `select id, event_id from media_assets order by id`), [
          { id: "ma-d1", event_id: "assistant:s1:m1:0" },
          { id: "ma-d1-lp", event_id: "assistant:s1:m1:0" },
          { id: "ma-t2", event_id: "assistant:s1:m2:0" },
        ], "artifacts move to a twin without any; a twin's own win");
        assert.deepEqual(all(db, `select id, event_id from link_previews`), [{ id: "lp-d1", event_id: "assistant:s1:m1:0" }]);
        assert.deepEqual(all(db, `select event_id, reply_external_id from reply_contexts order by event_id`), [
          { event_id: "assistant:s1:m1:0", reply_external_id: "q1" },
          { event_id: "assistant:s1:m2:0", reply_external_id: "q2" },
        ]);
        assert.deepEqual(all(db, `select event_id from chat_index order by event_id`), [{ event_id: "irc:acc:m3:cccc" }]);
        assert.equal(all(db, `select * from chat_mentions`).length, 0);
      });

      const step = lines.find((l) => l.message === "storage_migration_step");
      assert.deepEqual(step?.fields, { from: 34, to: 35, deleted: 2, converted: 1, artifactsMoved: 4 });
      assert.ok(lines.some((l) => l.message === "storage_schema_migrated" && l.fields?.from === 34));

      first = storage.read(snapshot);
      await storage.write((db) => db.pragma("user_version = 34"));
    } finally {
      storage.close();
    }

    // Running the step again is a no-op.
    const again: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const reopened = await Storage.open({ databasePath: dbPath, logger: captureLogger(again) });
    try {
      assert.deepEqual(reopened.read(snapshot), first);
      const step = again.find((l) => l.message === "storage_migration_step");
      assert.deepEqual(step?.fields, { from: 34, to: 35, deleted: 0, converted: 0, artifactsMoved: 0 });
    } finally {
      reopened.close();
    }
  });
});

test("v34→v35 leaves a database without IRC rows alone", async () => {
  await withDb(async (dbPath) => {
    {
      const storage = await Storage.open({ databasePath: dbPath });
      await storage.appendTimelineEvent(ev("assistant:s1:$mx:0", "$mx", { provider: "matrix", timelineKey: "matrix:acc:room:!r", role: "assistant" }), "skipped");
      await storage.appendTimelineEvent(ev("matrix:acc:$mx", "$mx", { provider: "matrix", timelineKey: "matrix:acc:room:!r", sender: { id: "@bot:example.org", isSelf: true } }), "skipped");
      await storage.write((db) => db.pragma("user_version = 34"));
      storage.close();
    }
    const storage = await Storage.open({ databasePath: dbPath });
    try {
      storage.read((db) => {
        assert.equal(Number(db.pragma("user_version", { simple: true })), LATEST_SCHEMA_VERSION);
        assert.deepEqual(all(db, `select id, role from timeline_events order by id`), [
          { id: "assistant:s1:$mx:0", role: "assistant" },
          { id: "matrix:acc:$mx", role: "user" },
        ]);
      });
    } finally {
      storage.close();
    }
  });
});

test("v34→v35 runs on an empty database", async () => {
  await withDb(async (dbPath) => {
    {
      const storage = await Storage.open({ databasePath: dbPath });
      await storage.write((db) => db.pragma("user_version = 34"));
      storage.close();
    }
    const storage = await Storage.open({ databasePath: dbPath });
    try {
      storage.read((db) => {
        assert.equal(Number(db.pragma("user_version", { simple: true })), LATEST_SCHEMA_VERSION);
        assert.equal(all(db, `select id from timeline_events`).length, 0);
      });
    } finally {
      storage.close();
    }
  });
});
