import {
  GuardFailed,
  type Sql,
  type SqlResult,
  type SqlValue,
  type Statement,
} from "@agent-sites/core";
import { Data, Effect, Random, Redacted } from "effect";
import pg from "pg";

const { builtins } = pg.types;

/** Results as SQLite gives them: every number a number, booleans 0 or 1. */
const parsers: Record<number, (text: string) => number> = {
  [builtins.INT8]: Number, // COUNT(*)
  [builtins.NUMERIC]: Number, // SUM of integers
  [builtins.BOOL]: (text) => (text === "t" ? 1 : 0),
};
const types = {
  getTypeParser: (oid: number, format?: "text" | "binary") =>
    parsers[oid] ?? pg.types.getTypeParser(oid, format),
} as pg.CustomTypesConfig;

/** Why a batch did not go through, as the driver says it. */
class NotDone extends Data.TaggedError("NotDone")<{ readonly cause: unknown }> {}
const ask = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (cause) => new NotDone({ cause }) });

/** `max` is how many connections may be open at once. */
export const openPostgres = (url: Redacted.Redacted, max = 5) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => connect(Redacted.value(url), max)),
      (pool) => Effect.promise(() => pool.end()),
    ),
    postgresSql,
  );

function connect(connectionString: string, max: number): pg.Pool {
  const pool = new pg.Pool({ connectionString, types, max, connectionTimeoutMillis: 10_000 });
  // A connection that drops, busy or idle, is replaced on the next query; unhandled, its error event
  // would end the process. A busy one also fails its query, which is where that is dealt with.
  pool.on("error", (error) => console.error(`Postgres connection lost: ${error.message}`));
  pool.on("connect", (client) => client.on("error", () => {}));
  return pool;
}

function postgresSql(pool: pg.Pool): Sql {
  const run = (
    queries: pg.QueryConfig[],
    attempt: number,
  ): Effect.Effect<SqlResult[], GuardFailed> =>
    // A batch that has begun goes on to its COMMIT or ROLLBACK, whoever stops waiting for it.
    Effect.uninterruptible(runBatch(pool, queries)).pipe(
      Effect.catchTag("NotDone", ({ cause }) => {
        if (isGuardFailure(cause)) return Effect.fail(new GuardFailed());
        if (attempt >= attemptsFor(cause)) return Effect.die(cause);
        return Effect.gen(function* () {
          yield* Effect.sleep((yield* Random.next) * Math.min(10 * 2 ** attempt, 500));
          return yield* run(queries, attempt + 1);
        });
      }),
    );
  return {
    dialect: "postgres",
    batch: (statements) => Effect.suspend(() => run(statements.map(toPostgres), 1)),
  };
}

const runBatch = Effect.fnUntraced(function* (pool: pg.Pool, queries: pg.QueryConfig[]) {
  const client = yield* ask(() => pool.connect());
  const work = Effect.gen(function* () {
    yield* ask(() => client.query("BEGIN ISOLATION LEVEL SERIALIZABLE"));
    const results = yield* Effect.forEach(
      queries,
      (query) =>
        Effect.map(
          ask(() => client.query(query)),
          resultOf,
        ),
      { concurrency: 1 },
    );
    yield* ask(() => client.query("COMMIT"));
    return results;
  });
  const undo = Effect.match(
    ask(() => client.query("ROLLBACK")),
    {
      onSuccess: () => client.release(),
      // Not given to anybody else.
      onFailure: () => client.release(true),
    },
  );
  const results = yield* Effect.tapCause(work, () => undo);
  client.release();
  return results;
});

const resultOf = ({ rows, command, rowCount }: pg.QueryResult): SqlResult => {
  const isWrite = command === "INSERT" || command === "UPDATE" || command === "DELETE";
  return { rows, changes: isWrite ? (rowCount ?? 0) : 0 };
};

/**
 * `?` becomes `$1::type`, except inside quotes. Postgres guesses the type of a bare parameter from
 * its surroundings and gives up on `? IS NULL` or `? = ?`, so each one states the type its value
 * has. NULL is written out because it must fit a column of any type.
 */
export function toPostgres({ sql, params = [] }: Statement): pg.QueryConfig {
  const values: SqlValue[] = [];
  let next = 0;
  const text = sql.replace(/'[^']*'|"[^"]*"|\?/g, (match) => {
    if (match !== "?") return match;
    if (next >= params.length) throw new Error(`More ? than parameters in: ${sql}`);
    const value = params[next++] as SqlValue;
    if (value === null) return "NULL";
    values.push(value);
    const type =
      typeof value === "string" ? "text" : Number.isInteger(value) ? "bigint" : "double precision";
    return `$${values.length}::${type}`;
  });
  if (next !== params.length) throw new Error(`More parameters than ? in: ${sql}`);
  return { text, values };
}

const isGuardFailure = (error: unknown) =>
  error instanceof pg.DatabaseError && error.code === "23514" && error.table === "guards";

/** How often a batch may run when it fails like this. Each run sees what others have committed. */
function attemptsFor(error: unknown): number {
  switch (error instanceof pg.DatabaseError && error.code) {
    case "40001": // serialization failure
    case "40P01": // deadlock
      return 20;
    // Two batches passed their guards and inserted the same key, or both found no table and created
    // it. Next time the loser sees the winner's work, as if they had run in turn. A real duplicate
    // fails the same way again.
    case "23505": // unique violation
    case "42P07": // duplicate table
    case "42710": // duplicate object: the type that comes with a table
      return 3;
    default:
      return 1;
  }
}
