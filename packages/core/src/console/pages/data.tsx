import type { Origin } from "@agent-sites/format";
import { Effect } from "effect";
import { Data, type Document, Sites } from "../../contracts.ts";
import { refuse } from "../../errors.ts";
import { htmlPage } from "../layout.tsx";
import { capital, count, type PageHandler, unknownForm, When, who } from "./shared.tsx";

const PAGE_SIZE = 50;
const COLUMNS = 6;
const CELL_LENGTH = 160;

const ORIGINS: Record<Origin, string> = {
  member: "Member",
  agent: "Agent",
  visitor: "From outside: a visitor",
  source: "From outside: another server",
  import: "Import",
};

/** `/sites/{id}/data/{collection}`: newest first, read only. */
export const dataPage = (id: string, collection: string): PageHandler =>
  Effect.fn("console.data")(function* ({ user, viewer, url, now }, form) {
    if (form) return yield* unknownForm();
    const sites = yield* Sites;
    const site = yield* sites.get(user, id, "editor");
    const { manifest } = yield* sites.readVersion(site);
    if (!Object.hasOwn(manifest.collections, collection))
      return yield* refuse("not_found", `The newest version of ${site.name} has no such data.`);
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const page = yield* (yield* Data).query(
      { siteId: site.id, manifest, actor: user, membership: site.role },
      collection,
      { orderBy: "createdAt", direction: "desc", limit: PAGE_SIZE, cursor },
    );
    const here = `/sites/${site.id}/data/${encodeURIComponent(collection)}`;
    const columns = commonFields(page.documents);
    return htmlPage({
      title: `${collection} in ${site.name}`,
      user: viewer,
      tab: "sites",
      children: (
        <>
          <div class="stack prose">
            <p>
              <a href={`/sites/${site.id}#data`}>Back to {site.name}</a>
            </p>
            <h1>{collection}</h1>
            <p>
              {count(page.total, "entry", "entries")}, newest first. To change something, open the
              site or ask an agent.
            </p>
          </div>
          {page.documents.length > 0 && (
            <section class="scroll" tabindex={0} aria-label={`Entries in ${collection}`}>
              <table>
                <thead>
                  <tr>
                    {columns.map((field) => (
                      <th scope="col">{field}</th>
                    ))}
                    <th scope="col">Last written by</th>
                    <th scope="col">Whole entry</th>
                  </tr>
                </thead>
                <tbody>
                  {page.documents.map((entry) => (
                    <tr>
                      {columns.map((field) => (
                        <td>{cell(entry.data[field])}</td>
                      ))}
                      <td>
                        {capital(who(entry.by, user))}, <When at={entry.updatedAt} now={now} />
                        <br />
                        <small>{originOf(entry)}</small>
                      </td>
                      <td>
                        <details>
                          <summary aria-label={`Show entry ${entry.id}`}>Show</summary>
                          <small>{entry.id}</small>
                          <pre class="code">{JSON.stringify(entry.data, null, 2)}</pre>
                        </details>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {(cursor || page.nextCursor) && (
            <nav class="row" aria-label="Pages">
              {cursor && (
                <a class="button" href={here}>
                  Newest
                </a>
              )}
              {page.nextCursor && (
                <a class="button" href={`${here}?cursor=${encodeURIComponent(page.nextCursor)}`}>
                  Older entries
                </a>
              )}
            </nav>
          )}
        </>
      ),
    });
  });

/** An entry someone edited can still hold words a visitor or another server put in before. */
function originOf({ by, outside }: Document): string {
  const alreadyOutside = by.origin === "visitor" || by.origin === "source";
  return outside && !alreadyOutside
    ? `${ORIGINS[by.origin]}, partly from outside`
    : ORIGINS[by.origin];
}

/** The fields most entries on this page have, in the order they first appear. */
function commonFields(documents: Document[]): string[] {
  const uses = new Map<string, number>();
  for (const { data } of documents)
    for (const field of Object.keys(data)) uses.set(field, (uses.get(field) ?? 0) + 1);
  const top = new Set(
    [...uses]
      .sort((a, b) => b[1] - a[1])
      .slice(0, COLUMNS)
      .map(([field]) => field),
  );
  return [...uses.keys()].filter((field) => top.has(field));
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const string =
    typeof value === "string"
      ? value
      : Array.isArray(value) && value.every((item) => typeof item !== "object")
        ? value.join(", ")
        : JSON.stringify(value);
  return string.length > CELL_LENGTH ? `${string.slice(0, CELL_LENGTH)}…` : string;
}
