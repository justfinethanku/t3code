import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ThreadRedaction from "./ThreadRedaction.ts";

// Synthetic, never a real credential.
const SECRET = "t3-test-secret-QZ93kxWv7Lp";
const THREAD = ThreadId.make("thread-redact");
const OTHER = ThreadId.make("thread-other");
const AT = "2026-11-30T12:00:00.000Z";

const withDatabase = <A, E, R>(use: (dbPath: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-redact-" }),
      "statev2.sqlite",
    );
    return yield* use(dbPath).pipe(
      Effect.provide(ThreadRedaction.layer.pipe(Layer.provideMerge(Sqlite.layerFromPath(dbPath)))),
    );
  });

const seedThread = Effect.fn("seedThread")(function* (
  threadId: ThreadId,
  secret: string,
  runStatus = "completed",
) {
  const sql = yield* SqlClient.SqlClient;
  const text = `Use the token ${secret} to sign in.`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${threadId}, 'project', 'Sign in', 'codex', 'full-access', 'default', ${AT}, ${AT}, '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${`run:${threadId}`}, ${threadId}, 1, 'codex', ${runStatus}, ${AT}, '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
    VALUES (${`event:${threadId}`}, ${threadId}, 'turn-item.updated', ${AT},
      ${JSON.stringify({ item: { output: text }, nested: JSON.stringify({ text }) })})
  `;
  yield* sql`
    INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
    VALUES (${`legacy:${threadId}`}, 'thread', ${threadId}, 1, 'thread.message-sent', ${AT}, 'provider',
      ${JSON.stringify({ text })}, '{}')
  `;
  // A streamed item is rewritten as it grows; each rewrite frees its previous version's bytes.
  for (const length of [10, 20, text.length]) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${`item:${threadId}`}, ${threadId}, 1, 'command', 'completed', ${AT},
        ${JSON.stringify({ output: `${text.slice(0, length)} ${"x".repeat(4000)} ${secret}` })})
      ON CONFLICT (turn_item_id) DO UPDATE SET payload_json = excluded.payload_json
    `;
  }
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${`message:${threadId}`}, ${threadId}, 'assistant', 0, ${AT}, ${AT},
      ${JSON.stringify({ text })})
  `;
});

const fileCopies = (dbPath: string, secret: string) =>
  ThreadRedaction.countFileCopies([dbPath, `${dbPath}-wal`], ThreadRedaction.storedForms(secret));

const searchHits = Effect.fn("searchHits")(function* (phrase: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_v2_message_search
    WHERE orchestration_v2_message_search MATCH ${`"${phrase}"`}
  `;
  return row?.count ?? 0;
});

// Contentless FTS5 hides a deleted row from MATCH while its segments still hold its trigrams.
const indexedTrigrams = Effect.fn("indexedTrigrams")(function* (text: string) {
  const sql = yield* SqlClient.SqlClient;
  let found = 0;
  for (let at = 0; at + 3 <= text.length; at++) {
    const trigram = new TextEncoder().encode(text.slice(at, at + 3).toLowerCase());
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search_data WHERE instr(block, ${trigram}) > 0
    `;
    if ((row?.count ?? 0) > 0) found += 1;
  }
  return found;
});

it.layer(NodeServices.layer)("ThreadRedaction", (it) => {
  it.effect("replaces the span in every record and leaves no copy in the file or WAL", () =>
    withDatabase((dbPath) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        yield* seedThread(THREAD, SECRET);
        yield* seedThread(OTHER, `${SECRET}-other`);
        const before = yield* sql<{ readonly payload: string; readonly updatedAt: string }>`
          SELECT payload_json AS payload, updated_at AS updatedAt
          FROM orchestration_v2_projection_turn_items WHERE thread_id = ${THREAD}
        `;
        assert.isAbove(yield* fileCopies(dbPath, SECRET), 0);
        assert.equal(yield* searchHits(SECRET), 2);

        const result = yield* redaction.redact({
          threadId: THREAD,
          span: SECRET,
          replacement: "[redacted]",
        });

        assert.deepEqual(result.tables.map((entry) => entry.table).toSorted(), [
          "orchestration_events",
          "orchestration_v2_events",
          "orchestration_v2_projection_messages",
          "orchestration_v2_projection_turn_items",
        ]);
        // The event holds a plain copy and one inside a JSON string; the item holds two.
        assert.equal(result.copies, 6);
        assert.isTrue(result.searchIndexRewritten);
        assert.isTrue(result.walTruncated);

        const after = yield* sql<{ readonly payload: string; readonly updatedAt: string }>`
          SELECT payload_json AS payload, updated_at AS updatedAt
          FROM orchestration_v2_projection_turn_items WHERE thread_id = ${THREAD}
        `;
        assert.deepEqual(after, [
          {
            payload: before[0]!.payload.replaceAll(SECRET, "[redacted]"),
            updatedAt: before[0]!.updatedAt,
          },
        ]);
        const [event] = yield* sql<{ readonly payload: string }>`
          SELECT payload_json AS payload FROM orchestration_v2_events WHERE thread_id = ${THREAD}
        `;
        const text = "Use the token [redacted] to sign in.";
        assert.deepEqual(JSON.parse(event!.payload), {
          item: { output: text },
          nested: JSON.stringify({ text }),
        });

        // Only the other thread's own copy, which shares the span as a prefix, remains.
        assert.equal(yield* searchHits(SECRET), 1);
        assert.equal(yield* searchHits("sign in"), 2);
        assert.equal(
          yield* fileCopies(dbPath, `${SECRET}-other`),
          yield* fileCopies(dbPath, SECRET),
        );
      }),
    ),
  );

  it.effect("matches a span stored as escaped JSON and keeps every record valid JSON", () =>
    withDatabase((dbPath) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        const quoted = 'pass"word\\QZ93kx';
        yield* seedThread(THREAD, quoted);
        assert.isAbove(yield* indexedTrigrams("QZ93kx"), 0);

        const result = yield* redaction.redact({
          threadId: THREAD,
          span: quoted,
          replacement: "[redacted]",
        });

        assert.equal(result.copies, 6);
        const [invalid] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_events WHERE NOT json_valid(payload_json)
        `;
        assert.equal(invalid?.count, 0);
        assert.equal(yield* fileCopies(dbPath, quoted), 0);
        assert.equal(yield* indexedTrigrams("QZ93kx"), 0);
      }),
    ),
  );

  it.effect("replaces a token next to colour codes, which JSON stores as \\u escapes", () =>
    withDatabase((dbPath) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        yield* seedThread(THREAD, SECRET);
        const coloured = `\x1b[32mexport TOKEN=${SECRET}\x1b[0m`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('item:coloured', ${THREAD}, 2, 'command', 'completed', ${AT},
            ${JSON.stringify({ output: coloured })})
        `;

        const result = yield* redaction.redact({
          threadId: THREAD,
          span: SECRET,
          replacement: "[redacted]",
        });

        assert.equal(result.copies, 7);
        const [item] = yield* sql<{ readonly payload: string }>`
          SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = 'item:coloured'
        `;
        assert.deepEqual(JSON.parse(item!.payload), {
          output: "\x1b[32mexport TOKEN=[redacted]\x1b[0m",
        });
        assert.equal(yield* fileCopies(dbPath, SECRET), 0);
      }),
    ),
  );

  it.effect("redacts messages where SQLite built no message search index", () =>
    withDatabase((dbPath) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        // As migration 69 leaves it where SQLite lacks the index's FTS5 options.
        for (const trigger of ["insert", "update", "delete"]) {
          yield* sql.unsafe(`DROP TRIGGER orchestration_v2_message_search_${trigger}`);
        }
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        yield* seedThread(THREAD, SECRET);

        const result = yield* redaction.redact({
          threadId: THREAD,
          span: SECRET,
          replacement: "[redacted]",
        });

        assert.isTrue(
          result.tables.some((entry) => entry.table === "orchestration_v2_projection_messages"),
        );
        assert.isFalse(result.searchIndexRewritten);
        assert.equal(yield* fileCopies(dbPath, SECRET), 0);
      }),
    ),
  );

  it.effect("refuses a copy stored with escapes T3 does not write, and changes nothing", () =>
    withDatabase(() =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        yield* seedThread(THREAD, SECRET);
        // A provider's own JSON encoder may escape any character, here the "Q".
        yield* sql`
          INSERT INTO orchestration_v2_projection_plans (plan_id, thread_id, node_id, kind, status, payload_json)
          VALUES ('plan', ${THREAD}, 'node', 'todo', 'completed',
            ${`{"text":"${SECRET.replace("Q", "\\u0051")}"}`})
        `;

        const failure = yield* Effect.flip(
          redaction.redact({ threadId: THREAD, span: SECRET, replacement: "[redacted]" }),
        );

        assert.equal(failure.code, "invalid_request");
        assert.include(failure.detail, "orchestration_v2_projection_plans");
        assert.equal(yield* searchHits(SECRET), 1);
      }),
    ),
  );

  it.effect("refuses a thread with active work and changes nothing", () =>
    withDatabase((dbPath) =>
      Effect.gen(function* () {
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        yield* seedThread(THREAD, SECRET, "running");
        const before = yield* fileCopies(dbPath, SECRET);

        const failure = yield* Effect.flip(
          redaction.redact({ threadId: THREAD, span: SECRET, replacement: "[redacted]" }),
        );

        assert.equal(failure.code, "invalid_request");
        assert.include(failure.detail, "idle");
        assert.isAbove(before, 0);
        assert.equal(yield* searchHits(SECRET), 1);
      }),
    ),
  );

  it.effect("refuses an unknown thread, a short span and a replacement that holds it", () =>
    withDatabase(() =>
      Effect.gen(function* () {
        const redaction = yield* ThreadRedaction.ThreadRedaction;
        yield* seedThread(THREAD, SECRET);
        const missing = yield* Effect.flip(
          redaction.redact({
            threadId: ThreadId.make("thread-missing"),
            span: SECRET,
            replacement: "[redacted]",
          }),
        );
        assert.equal(missing.code, "thread_not_found");
        const short = yield* Effect.flip(
          redaction.redact({ threadId: THREAD, span: "QZ93", replacement: "[redacted]" }),
        );
        assert.equal(short.code, "invalid_request");
        const holds = yield* Effect.flip(
          redaction.redact({ threadId: THREAD, span: SECRET, replacement: `<${SECRET}>` }),
        );
        assert.equal(holds.code, "invalid_request");
        assert.equal(yield* searchHits(SECRET), 1);
      }),
    ),
  );
});
