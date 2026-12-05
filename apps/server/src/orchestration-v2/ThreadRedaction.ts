import { NonNegativeInt, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

const MIN_REDACTION_SPAN_LENGTH = 8;
export const DEFAULT_REDACTION_REPLACEMENT = "[redacted]";

const ACTIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"];
// T3 thread references; a provider_thread_id is the provider's own id.
const THREAD_KEY_COLUMN = /^(?:(?:source|target|child)_)?thread_id$/;
const ID_COLUMN = /(^|_)id$/;
const MESSAGES_TABLE = "orchestration_v2_projection_messages";
const MESSAGE_SEARCH_TABLE = "orchestration_v2_message_search";
// Legacy events key a thread's stream by aggregate kind and stream id, as their indexes do.
const LEGACY_EVENTS_TABLE = "orchestration_events";

export class ThreadRedactionError extends Schema.TaggedError<ThreadRedactionError>()(
  "ThreadRedactionError",
  {
    code: Schema.Literals(["thread_not_found", "invalid_request", "orchestration_error"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

const ThreadRedactionTable = Schema.Struct({
  table: Schema.String,
  rows: NonNegativeInt,
  copies: NonNegativeInt,
});
type ThreadRedactionTable = typeof ThreadRedactionTable.Type;

export const ThreadRedactionResult = Schema.Struct({
  copies: NonNegativeInt,
  tables: Schema.Array(ThreadRedactionTable),
  searchIndexRewritten: Schema.Boolean,
  // A reader can keep old frames in the WAL.
  walTruncated: Schema.Boolean,
});
type ThreadRedactionResult = typeof ThreadRedactionResult.Type;

export class ThreadRedaction extends Context.Service<
  ThreadRedaction,
  {
    /**
     * Replaces `span` with `replacement` in every record of an idle thread, in
     * place: ids, timestamps and the rest of each record stay. Old cell bytes
     * are zeroed, the search index is merged, and the WAL is emptied.
     */
    readonly redact: (input: {
      readonly threadId: ThreadId;
      readonly span: string;
      readonly replacement: string;
    }) => Effect.Effect<ThreadRedactionResult, ThreadRedactionError>;
  }
>()("t3/orchestration-v2/ThreadRedaction") {}

/** The span as stored raw, as a JSON string, and as JSON inside a JSON string. */
export const storedForms = (text: string): ReadonlyArray<string> => {
  const once = JSON.stringify(text).slice(1, -1);
  return [text, once, JSON.stringify(once).slice(1, -1)];
};

/**
 * Counts the span's stored forms in files, read as bytes so space SQLite freed
 * counts too. Reading never locks the database.
 */
export const countFileCopies = Effect.fn("ThreadRedaction.countFileCopies")(function* (
  paths: ReadonlyArray<string>,
  forms: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const needles = [...new Set(forms)].map((form) => Buffer.from(form, "utf8"));
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  let copies = 0;
  for (const path of paths) {
    if (!(yield* fs.exists(path))) continue;
    let carry = Buffer.alloc(0);
    yield* fs.stream(path, { chunkSize: 8 * 1024 * 1024 }).pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          const window = Buffer.concat([carry, chunk]);
          for (const needle of needles) {
            for (let at = window.indexOf(needle); at !== -1; at = window.indexOf(needle, at + 1)) {
              if (at + needle.length > carry.length) copies += 1;
            }
          }
          carry = window.subarray(Math.max(0, window.length - overlap));
        }),
      ),
    );
  }
  return copies;
});

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

interface Target {
  readonly table: string;
  readonly keys: ReadonlyArray<string>;
  readonly columns: ReadonlyArray<string>;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readTargets = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly tableName: string;
      readonly columnName: string;
      readonly columnType: string;
    }>`
      SELECT tables.name AS tableName, columns.name AS columnName, columns.type AS columnType
      FROM pragma_table_list AS tables, pragma_table_info(tables.name) AS columns
      WHERE tables.schema = 'main' AND tables.type = 'table' AND tables.name NOT LIKE 'sqlite_%'
    `;
    const byTable = new Map<string, { keys: Array<string>; columns: Array<string> }>();
    for (const row of rows) {
      const target = byTable.get(row.tableName) ?? { keys: [], columns: [] };
      byTable.set(row.tableName, target);
      const isKey =
        THREAD_KEY_COLUMN.test(row.columnName) ||
        (row.tableName === LEGACY_EVENTS_TABLE && row.columnName === "stream_id");
      if (isKey) target.keys.push(row.columnName);
      else if (
        !ID_COLUMN.test(row.columnName) &&
        ["TEXT", ""].includes(row.columnType.toUpperCase())
      )
        target.columns.push(row.columnName);
    }
    return [...byTable]
      .filter(([, target]) => target.keys.length > 0 && target.columns.length > 0)
      .map(([table, target]): Target => ({ table, ...target }));
  });

  const redactInTransaction = Effect.fn("ThreadRedaction.redactInTransaction")(function* (
    threadId: ThreadId,
    forms: ReadonlyArray<readonly [string, string]>,
    span: string,
  ) {
    const [thread] = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `;
    if (thread === undefined) {
      return yield* new ThreadRedactionError({
        code: "thread_not_found",
        detail: `Thread ${threadId} was not found.`,
      });
    }
    const [active] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status IN ${sql.in(ACTIVE_RUN_STATUSES)}
    `;
    if ((active?.count ?? 0) > 0) {
      return yield* new ThreadRedactionError({
        code: "invalid_request",
        detail: `Thread ${threadId} has work queued or running. Redact it once it is idle, so no turn writes the old text back.`,
      });
    }

    const tables: Array<ThreadRedactionTable> = [];
    for (const target of yield* readTargets) {
      const scopeOf = (row: string) =>
        target.table === LEGACY_EVENTS_TABLE
          ? `${row}.aggregate_kind = 'thread' AND ${row}.stream_id = ?`
          : target.keys.map((key) => `${row}.${quote(key)} = ?`).join(" OR ");
      const scope = scopeOf(quote(target.table));
      const scopeParams = target.keys.map(() => threadId);
      const matchesIn = (column: string) =>
        forms.map(() => `instr(${quote(column)}, ?) > 0`).join(" OR ");
      const matchParams = forms.map(([form]) => form);
      const [matched] = yield* sql.unsafe<{ readonly rows: number }>(
        `SELECT COUNT(*) AS rows FROM ${quote(target.table)}
         WHERE (${scope}) AND (${target.columns.map(matchesIn).join(" OR ")})`,
        [...scopeParams, ...target.columns.flatMap(() => matchParams)],
      );
      const rows = matched?.rows ?? 0;
      let copies = 0;
      for (const column of rows === 0 ? [] : target.columns) {
        const c = quote(column);
        // Longest form first, so an escaped copy is replaced whole.
        const replaced = forms.reduce((value) => `replace(${value}, ?, ?)`, c);
        const replaceParams = forms.flatMap(([form, replacement]) => [form, replacement]);
        const occurrences = forms
          .map(() => `(length(${c}) - length(replace(${c}, ?, ''))) / length(?)`)
          .join(" + ");
        const occurrenceParams = forms.flatMap(([form]) => [form, form]);
        const where = `(${scope}) AND (${matchesIn(column)})`;
        const [found] = yield* sql.unsafe<{
          readonly copies: number | null;
          readonly broken: number | null;
        }>(
          `SELECT SUM(${occurrences}) AS copies,
             SUM(json_valid(${c}) AND NOT json_valid(${replaced})) AS broken
           FROM ${quote(target.table)} WHERE ${where}`,
          [...occurrenceParams, ...replaceParams, ...scopeParams, ...matchParams],
        );
        if (found?.copies == null) continue;
        if ((found.broken ?? 0) > 0) {
          return yield* new ThreadRedactionError({
            code: "invalid_request",
            detail: `Replacing the span would break the JSON of ${found.broken} record(s) in ${target.table}. Choose a span that does not cross a quote or escape. Nothing was changed.`,
          });
        }
        yield* sql.unsafe(`UPDATE ${quote(target.table)} SET ${c} = ${replaced} WHERE ${where}`, [
          ...replaceParams,
          ...scopeParams,
          ...matchParams,
        ]);
        copies += found.copies;
      }
      for (const column of target.columns) {
        const c = quote(column);
        // A copy stored with escapes JSON.stringify does not write is none of the forms. Only a
        // value with a backslash can hold one; refuse rather than leave it.
        const [encoded] = yield* sql.unsafe<{ readonly count: number }>(
          `SELECT COUNT(*) AS count FROM ${quote(target.table)} AS record,
             json_tree(CASE WHEN json_valid(record.${c}) THEN record.${c} ELSE 'null' END) AS node
           WHERE (${scopeOf("record")}) AND instr(record.${c}, '\\') > 0
             AND node.type = 'text' AND instr(node.atom, ?) > 0`,
          [...scopeParams, span],
        );
        if ((encoded?.count ?? 0) > 0) {
          return yield* new ThreadRedactionError({
            code: "invalid_request",
            detail: `${encoded?.count} value(s) in ${target.table} hold the span in an escaped form T3 cannot rewrite in place. Nothing was changed.`,
          });
        }
      }
      if (rows > 0) tables.push({ table: target.table, rows, copies });
    }

    // Migration 69 leaves the index out where SQLite lacks its FTS5 options.
    const searchIndex = yield* sql`
      SELECT 1 FROM sqlite_master WHERE name = ${MESSAGE_SEARCH_TABLE}
    `;
    const searchIndexRewritten =
      searchIndex.length > 0 && tables.some((entry) => entry.table === MESSAGES_TABLE);
    if (searchIndexRewritten) {
      // Contentless FTS5 keeps a deleted row's trigrams in its segments until they merge.
      yield* sql.unsafe(
        `INSERT INTO ${MESSAGE_SEARCH_TABLE} (${MESSAGE_SEARCH_TABLE}) VALUES ('optimize')`,
      );
    }
    return {
      copies: tables.reduce((total, entry) => total + entry.copies, 0),
      tables,
      searchIndexRewritten,
    };
  });

  const redact = Effect.fn("ThreadRedaction.redact")(function* (input: {
    readonly threadId: ThreadId;
    readonly span: string;
    readonly replacement: string;
  }) {
    if (input.span.length < MIN_REDACTION_SPAN_LENGTH) {
      return yield* new ThreadRedactionError({
        code: "invalid_request",
        detail: `The span is shorter than ${MIN_REDACTION_SPAN_LENGTH} characters, so it could match unrelated text.`,
      });
    }
    if (input.replacement.includes(input.span)) {
      return yield* new ThreadRedactionError({
        code: "invalid_request",
        detail: "The replacement contains the span.",
      });
    }
    const replacements = storedForms(input.replacement);
    const forms = [
      ...new Map(
        storedForms(input.span).map((form, level) => [form, replacements[level]!] as const),
      ),
    ].toSorted(([a], [b]) => b.length - a.length);

    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [setting] = yield* sql<{ readonly secure_delete: number }>`PRAGMA secure_delete`;
          // Zeroes every cell and page the rewrite frees, so their bytes do not keep the span.
          yield* sql`PRAGMA secure_delete = ON`;
          return yield* redactInTransaction(input.threadId, forms, input.span).pipe(
            Effect.ensuring(
              sql
                .unsafe(`PRAGMA secure_delete = ${setting?.secure_delete === 1 ? "ON" : "OFF"}`)
                .pipe(Effect.ignore),
            ),
          );
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "ThreadRedactionError"
            ? cause
            : new ThreadRedactionError({
                code: "orchestration_error",
                detail: "The database refused the redaction. Nothing was changed.",
                cause,
              }),
        ),
      );
    // Old frames of the rewritten pages stay in the WAL until it restarts.
    const checkpoint = yield* sql<{
      readonly busy: number;
      readonly log: number;
    }>`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orElseSucceed(() => undefined),
    );
    return {
      ...result,
      walTruncated: checkpoint !== undefined && checkpoint.busy === 0 && checkpoint.log === 0,
    };
  });

  return ThreadRedaction.of({ redact });
});

export const layer = Layer.effect(ThreadRedaction, make);
