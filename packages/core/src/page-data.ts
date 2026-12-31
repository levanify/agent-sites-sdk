/** What the scripts of a page can ask of `/_sites/data`. The data service applies the rules. */
import { explain, int, oneOf, reading, record } from "@agent-kit/product/effect/schema";
import { LIMITS } from "@agent-sites/format";
import { Effect, Result, Schema } from "effect";
import { Data, type DataContext, type Document, type Write } from "./contracts.ts";
import { refuse, type SiteError } from "./errors.ts";

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]);
const QueryInput = Schema.Struct({
  where: Schema.optional(
    record(
      Schema.String,
      Schema.Union([
        Scalar,
        Schema.Struct({
          eq: Schema.optional(Scalar),
          ne: Schema.optional(Scalar),
          gt: Schema.optional(Scalar),
          gte: Schema.optional(Scalar),
          lt: Schema.optional(Scalar),
          lte: Schema.optional(Scalar),
          in: Schema.optional(Schema.Array(Scalar)),
        }),
      ]),
    ),
  ),
  orderBy: Schema.optional(Schema.String),
  direction: Schema.optional(Schema.Literals(["asc", "desc"])),
  limit: Schema.optional(int.check(Schema.isGreaterThan(0))),
  cursor: Schema.optional(Schema.String),
});

const data = record(Schema.String, Schema.Unknown);
const target = { collection: Schema.String, id: Schema.String };
const rev = Schema.optional(int);
const WritesInput = Schema.Struct({
  writes: Schema.Array(
    oneOf("op", [
      Schema.Struct({
        op: Schema.Literal("create"),
        ...{ ...target, id: Schema.optional(Schema.String), data },
      }),
      Schema.Struct({ op: Schema.Literal("update"), ...target, data, rev }),
      Schema.Struct({ op: Schema.Literal("replace"), ...target, data, rev }),
      Schema.Struct({ op: Schema.Literal("upsert"), ...target, data }),
      Schema.Struct({ op: Schema.Literal("delete"), ...target, rev }),
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(LIMITS.writesPerBatch)),
});

const parseJson = (text: string, what: string): Result.Result<unknown, SiteError> =>
  Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => refuse("invalid", `${what} is not valid JSON.`),
  });

function parse<S extends Schema.Decoder<unknown>>(
  schema: S,
  text: string,
  what: string,
): Result.Result<S["Type"], SiteError> {
  return Result.flatMap(parseJson(text, what), (value) =>
    Result.mapError(Schema.decodeUnknownResult(schema, reading)(value), (error) => {
      const [first] = explain(error);
      const where = first?.path.length ? ` at ${first.path.join(".")}` : "";
      return refuse("invalid", `${what}${where}: ${first?.message}`);
    }),
  );
}

/** Documents, one document, or how often a collection has changed. */
export const readData = Effect.fnUntraced(function* (ctx: DataContext, url: URL) {
  const service = yield* Data;
  const [collection, id, ...rest] = yield* Effect.fromResult(
    Result.all(url.pathname.slice("/_sites/data/".length).split("/").map(decode)),
  );
  if (!collection || id === "" || rest.length)
    return yield* refuse(
      "not_found",
      "Use /_sites/data/{collection} or /_sites/data/{collection}/{id}.",
    );
  if (id !== undefined) return forPage(ctx.membership, yield* service.get(ctx, collection, id));
  if (url.searchParams.has("revision"))
    return { revision: yield* service.revision(ctx, collection) };
  const query = parse(QueryInput, url.searchParams.get("q") ?? "{}", "The query");
  const result = yield* service.query(ctx, collection, yield* Effect.fromResult(query));
  return { ...result, documents: result.documents.map((found) => forPage(ctx.membership, found)) };
});

/** The writes in the body of a request. */
export const writesIn = (text: string) => parse(WritesInput, text, "The request body");

/** Stores them all, or none. */
export const writeData = Effect.fnUntraced(function* (ctx: DataContext, writes: readonly Write[]) {
  const documents = yield* (yield* Data).write(ctx, writes);
  return { documents: documents.map((written) => written && forPage(ctx.membership, written)) };
});

/** Pages learn what kind of writer it was, and a name only if the site is shared with the reader. */
const forPage = (role: DataContext["membership"], document: Document) => ({
  id: document.id,
  rev: document.rev,
  data: document.data,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
  by: { origin: document.by.origin, label: role ? document.by.label : null },
  mine: document.mine,
});

const decode = (segment: string): Result.Result<string, SiteError> =>
  Result.try({
    try: () => decodeURIComponent(segment),
    catch: () => refuse("invalid", "The address is not correctly encoded."),
  });
