/** What an export says: archive.json, and the documents in data/. */
import { type ArchivedDocument, dataPath, FORMAT_VERSION, parseJson } from "@agent-sites/format";
import { Effect, Result, Schema, Stream } from "effect";
import { refuse, type SiteError } from "../errors.ts";
import type { Archive } from "./archive.ts";

const Info = Schema.Struct({
  format: Schema.Literal(FORMAT_VERSION),
  name: Schema.String,
  slug: Schema.String.check(Schema.isMaxLength(100)),
  version: Schema.Finite,
});
const infoOf = Schema.decodeUnknownResult(Info);
export const readInfo = (text: string) => infoOf(jsonOf(text));

/** ISO 8601 in UTC, a day that exists. */
const Moment = Schema.String.check(
  Schema.isPattern(
    /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/,
  ),
);

const Line = Schema.Struct({
  id: Schema.String,
  data: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Moment,
  updatedAt: Moment,
  origin: Schema.Literals(["member", "agent", "visitor", "source", "import"]),
  outside: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(63))),
});
const readLine: (value: unknown) => Result.Result<ArchivedDocument, unknown> =
  Schema.decodeUnknownResult(Line);

/** Undefined, which fits no schema, where there is no JSON. */
const jsonOf = (text: string) => Result.getOrUndefined(parseJson(text));

function* linesOf(
  path: string,
  bytes: Uint8Array,
): Generator<Result.Result<ArchivedDocument, SiteError>> {
  const decoder = new TextDecoder();
  for (let start = 0, line = 1; start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    yield Result.mapError(readLine(jsonOf(decoder.decode(bytes.subarray(start, end)))), () =>
      refuse("invalid", `${path} line ${line} is not an exported document. Export the site again.`),
    );
    start = end + 1;
  }
}

/** One line at a time: parsed documents take several times the memory of their text. */
export const readDocuments = (path: string, bytes: Uint8Array) =>
  Stream.suspend(() => Stream.fromIterable(linesOf(path, bytes), { chunkSize: 1 })).pipe(
    Stream.mapEffect(Effect.fromResult),
  );

/** All parts of a collection, one in memory at a time, in whatever order they are. */
export const documentsOf = ({ entries }: Archive, collection: string) =>
  Stream.flatMap(entries, ({ place, bytes }) =>
    place.kind === "data" && place.collection === collection
      ? Stream.unwrap(
          Effect.map(bytes, (read) => readDocuments(dataPath(place.collection, place.part), read)),
        )
      : Stream.empty,
  );
