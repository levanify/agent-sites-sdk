import { type ArchivedDocument, knownJson } from "@agent-sites/format";
import { type Archive, jsonLines } from "./contents.ts";
import { sha256 } from "./names.ts";

interface Digest {
  count: number;
  hash: string;
}

/** Files byte by byte; documents by id, content and times. Who wrote them may change on the way. */
export function compare(source: Archive, copy: Archive) {
  const digest = (items: string[]): Digest => ({
    count: items.length,
    hash: sha256(items.sort().join("\n")),
  });
  const files = ({ files }: Archive) =>
    digest([...files].map(([path, bytes]) => `${path} ${sha256(bytes)}`));
  const documents = ({ data }: Archive, collection: string) =>
    digest(
      jsonLines(data.get(collection)).map((line) => {
        const {
          id,
          data,
          createdAt,
          updatedAt,
          outside = true,
        } = knownJson(line) as ArchivedDocument;
        return canonical({ id, data, createdAt, updatedAt, outside });
      }),
    );
  const row = (what: string, a: Digest, b: Digest) => ({
    ...{ what, source: a, copy: b },
    same: a.hash === b.hash,
  });
  const collections = [...new Set([...source.data.keys(), ...copy.data.keys()])].sort();
  return [
    row("files", files(source), files(copy)),
    ...collections.map((name) =>
      row(`data ${name}`, documents(source, name), documents(copy, name)),
    ),
  ];
}

/** JSON with sorted keys: databases may give them back in another order. */
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, part) =>
    typeof part === "object" && part !== null && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );
