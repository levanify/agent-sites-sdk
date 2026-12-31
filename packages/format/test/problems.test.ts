/** What a site.json is told when one thing in it is wrong, word for word: agents repair it from this. */
import { expect, test } from "vitest";
import { parseManifest } from "../src/index.ts";

const good = {
  $schema: "https://example.com/site.json",
  format: 1,
  name: "Trip",
  description: "A week in Kyoto",
  fallback: "index.html",
  collections: {
    stops: {
      description: "Places",
      schema: { type: "object" },
      access: { read: "anyone", create: "viewer", update: "author", delete: "editor" },
    },
  },
  sources: {
    weather: {
      description: "Every morning",
      url: "https://api.example.com/now",
      headers: { accept: "application/json" },
      schedule: "0 6 * * *",
      timezone: "Asia/Tokyo",
      into: "stops",
      mode: "rows",
      items: "data.results",
      key: "id",
      fields: { title: "name" },
      prune: false,
    },
  },
  hosts: ["tile.openstreetmap.org"],
};
const wrongs = [null, 0, 1.5, true, "", "Not a name", "x".repeat(2_100), [], [1], {}, { a: 1 }, { "Not a name": {} }]; // biome-ignore format: a list

type Path = (string | number)[];
const placesIn = (value: unknown, path: Path = []): Path[] => [
  path,
  ...(typeof value === "object" && value !== null
    ? Object.entries(value).flatMap(([key, inside]) => placesIn(inside, [...path, key]))
    : []),
];
const put = (value: unknown, [key, ...rest]: Path, wrong: unknown): unknown => {
  if (key === undefined) return wrong;
  const copy: Record<string, unknown> = Array.isArray(value)
    ? [...value]
    : { ...(value as object) };
  copy[key] = put(copy[key], rest, wrong);
  return Array.isArray(value) ? Object.values(copy) : copy;
};
const answer = (manifest: unknown) => {
  const result = parseManifest(JSON.stringify(manifest));
  return result.ok ? "fine" : result.problems;
};
const short = (value: unknown) => (JSON.stringify(value) ?? "left out").slice(0, 40);

test("every field says what is wrong with it", () => {
  const said = placesIn(good).flatMap((path) =>
    [undefined, ...wrongs].map((wrong) => [
      `${path.join(".") || "all of it"} = ${short(wrong)}`,
      answer(put(good, path, wrong) ?? null),
    ]),
  );
  expect(Object.fromEntries(said)).toMatchSnapshot();
});

test("several mistakes are told together, in this order", () => {
  const source = good.sources.weather;
  expect({
    "names and unknown fields": answer({
      ...{ format: 2, nme: "x", more: 1 },
      collections: { Stops: {}, stops: { acces: {}, access: { read: "all", write: "anyone" } } },
      sources: {
        "Not a name": source,
        rate: { ...source, url: "http://x", headers: { "a b": 1 } },
      },
      hosts: ["localhost", "a.example.com", 3],
    }),
    "too many": answer({
      ...good,
      hosts: Array(21).fill("a.example.com"),
      sources: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, source])),
      collections: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`c${i}`, {}])),
    }),
    "rows without a key into nothing": answer({
      ...good,
      collections: {},
      sources: { rate: { ...source, key: undefined }, other: { ...source, key: "", into: "X" } },
    }),
    "schemas beside another mistake": answer({
      ...good,
      name: "",
      collections: { stops: { schema: { type: "text", $ref: "#" } }, notes: { schema: 1 } },
    }),
  }).toMatchSnapshot();
});

test("what is left out gets its default", () => {
  const { url } = good.sources.weather;
  expect(
    parseManifest(
      JSON.stringify({
        ...{ format: 1, name: "Trip" },
        collections: { stops: {}, notes: { access: {} }, more: { access: { read: "viewer" } } },
        sources: { rate: { url: ` ${url} `, into: "stops" } },
      }),
    ),
  ).toMatchSnapshot();
});
