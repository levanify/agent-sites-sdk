import { type CleanedWhere, createAdapterFactory } from "better-auth/adapters";
import { all, first } from "../db/sql.ts";
import type { Sql, SqlValue, Statement } from "../ports.ts";

const snake = (name: string) => name.replace(/[A-Z]+/g, (letters) => `_${letters.toLowerCase()}`);
const table = (model: string) => `auth_${snake(model)}`;

const COMPARE: Partial<Record<CleanedWhere["operator"], string>> = {
  eq: "=",
  ne: "<>",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
};

function condition({ field, operator, value }: CleanedWhere): Statement {
  const column = snake(field);
  if (Array.isArray(value)) {
    if (value.length === 0) return { sql: operator === "in" ? "1 = 0" : "1 = 1" };
    const list = value.map(() => "?").join(", ");
    return { sql: `${column} ${operator === "in" ? "IN" : "NOT IN"} (${list})`, params: value };
  }
  if (value === null) return { sql: `${column} IS ${operator === "ne" ? "NOT NULL" : "NULL"}` };
  const compare = COMPARE[operator];
  // The features we use never search by substring. Better to hear about it than to guess.
  if (!compare) throw new Error(`The auth database adapter does not support "${operator}"`);
  return { sql: `${column} ${compare} ?`, params: [value as SqlValue] };
}

/** better-auth's rule: every AND condition holds, and at least one of the OR conditions if any. */
function where(conditions: CleanedWhere[] = []): Required<Statement> {
  const and = conditions.filter((c) => c.connector !== "OR").map(condition);
  const or = conditions.filter((c) => c.connector === "OR").map(condition);
  const parts = and.map((c) => c.sql);
  if (or.length) parts.push(`(${or.map((c) => c.sql).join(" OR ")})`);
  return {
    sql: parts.length ? ` WHERE ${parts.join(" AND ")}` : "",
    params: [...and, ...or].flatMap((c) => c.params ?? []),
  };
}

/** Lets better-auth store its data through our `Sql` port, on any database that implements it. */
export const sqlAdapter = (db: Sql) =>
  createAdapterFactory({
    config: {
      adapterId: "agent-sites",
      supportsJSON: false,
      supportsDates: false,
      supportsBooleans: false,
      supportsArrays: false,
      supportsNumericIds: false,
      transaction: false,
    },
    adapter: ({ schema, getDefaultModelName }) => {
      const columns = (model: string) =>
        [...new Set(["id", ...Object.keys(schema[getDefaultModelName(model)]?.fields ?? {})])]
          .map((field) => `${snake(field)} AS "${field}"`)
          .join(", ");
      const one = (model: string, conditions: CleanedWhere[]): Required<Statement> => {
        const { sql, params } = where(conditions);
        return { sql: ` WHERE id IN (SELECT id FROM ${table(model)}${sql} LIMIT 1)`, params };
      };
      const assign = (values: Record<string, unknown>): Required<Statement> => ({
        sql: Object.keys(values)
          .map((field) => `${snake(field)} = ?`)
          .join(", "),
        params: Object.values(values) as SqlValue[],
      });
      const changed = async (statement: Statement) =>
        (await db.batch([statement]))[0]?.changes ?? 0;

      return {
        async create({ model, data }) {
          const fields = Object.keys(data);
          await db.batch([
            {
              sql: `INSERT INTO ${table(model)} (${fields.map(snake).join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`,
              params: Object.values(data) as SqlValue[],
            },
          ]);
          return data;
        },
        async findOne<T>({ model, where: conditions }: { model: string; where: CleanedWhere[] }) {
          const { sql, params } = where(conditions);
          return first<T>(db, {
            sql: `SELECT ${columns(model)} FROM ${table(model)}${sql} LIMIT 1`,
            params,
          });
        },
        async findMany({ model, where: conditions, limit, offset, sortBy }) {
          const { sql, params } = where(conditions);
          const order = sortBy ? ` ORDER BY ${snake(sortBy.field)} ${sortBy.direction}` : "";
          return all(db, {
            sql: `SELECT ${columns(model)} FROM ${table(model)}${sql}${order} LIMIT ? OFFSET ?`,
            params: [...params, limit, offset ?? 0],
          });
        },
        async count({ model, where: conditions }) {
          const { sql, params } = where(conditions);
          const row = await first<{ n: number }>(db, {
            sql: `SELECT COUNT(*) AS n FROM ${table(model)}${sql}`,
            params,
          });
          return row?.n ?? 0;
        },
        async update<T>({
          model,
          where: conditions,
          update,
        }: {
          model: string;
          where: CleanedWhere[];
          update: T;
        }) {
          const set = assign(update as Record<string, unknown>);
          const { sql, params } = one(model, conditions);
          return first<T>(db, {
            sql: `UPDATE ${table(model)} SET ${set.sql}${sql} RETURNING ${columns(model)}`,
            params: [...set.params, ...params],
          });
        },
        async updateMany({ model, where: conditions, update }) {
          const set = assign(update);
          const { sql, params } = where(conditions);
          return changed({
            sql: `UPDATE ${table(model)} SET ${set.sql}${sql}`,
            params: [...set.params, ...params],
          });
        },
        async delete({ model, where: conditions }) {
          const { sql, params } = where(conditions);
          await db.batch([{ sql: `DELETE FROM ${table(model)}${sql}`, params }]);
        },
        async deleteMany({ model, where: conditions }) {
          const { sql, params } = where(conditions);
          return changed({ sql: `DELETE FROM ${table(model)}${sql}`, params });
        },
        // The next two decide who wins a race for a code or a refresh token, so each is one statement.
        async consumeOne<T>({
          model,
          where: conditions,
        }: {
          model: string;
          where: CleanedWhere[];
        }) {
          const { sql, params } = one(model, conditions);
          return first<T>(db, {
            sql: `DELETE FROM ${table(model)}${sql} RETURNING ${columns(model)}`,
            params,
          });
        },
        async incrementOne<T>({
          model,
          where: conditions,
          increment,
          set = {},
        }: {
          model: string;
          where: CleanedWhere[];
          increment: Record<string, number>;
          set?: Record<string, unknown>;
        }) {
          const absolute = assign(set);
          const deltas = Object.keys(increment).map(
            (field) => `${snake(field)} = COALESCE(${snake(field)}, 0) + ?`,
          );
          const { sql, params } = one(model, conditions);
          return first<T>(db, {
            sql: `UPDATE ${table(model)} SET ${[absolute.sql, ...deltas].filter(Boolean).join(", ")}${sql} RETURNING ${columns(model)}`,
            params: [...absolute.params, ...Object.values(increment), ...params],
          });
        },
      };
    },
  });
