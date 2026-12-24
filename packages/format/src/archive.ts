/**
 * Where things are in a .tar.gz of a site. Every reader goes by this, so that none of them drops
 * what another would keep or refuse.
 */

export const MANIFEST_PATH = "site.json";

/** Layout of an export archive (.tar.gz). An export from any host imports into any other. */
export const ARCHIVE = {
  /** Site files live under this folder, site.json included. */
  files: "files/",
  /**
   * JSON Lines by collection: `data/<collection>.jsonl`, each line an ArchivedDocument. A large
   * collection continues in `data/<collection>.2.jsonl`, `.3.jsonl` and so on. Collections that
   * site.json no longer declares are included.
   */
  data: "data/",
  /** ArchiveInfo as JSON. */
  info: "archive.json",
} as const;

/** What one file of an archive is. A plain folder of a site has only files. */
export type ArchivePlace =
  | { kind: "info" }
  | { kind: "file"; path: string }
  /** `part` counts from 1. */
  | { kind: "data"; collection: string; part: number };

export type ArchiveLayout =
  /** By path in the archive. What is left out has no place. */
  { ok: true; places: Map<string, ArchivePlace> } | { ok: false; problem: string };

/** Path of one part of a collection, counted from 1. `placeInExport` reads it back. */
export const dataPath = (collection: string, part: number) =>
  `${ARCHIVE.data}${collection}${part === 1 ? "" : `.${part}`}.jsonl`;

const isMacJunk = (path: string) => /(^|\/)(\._[^/]*|\.DS_Store)$/.test(path);
const isToolFolder = (path: string) => /(^|\/)(node_modules|\.git)(\/|$)/.test(path);
/** Where an export keeps site files. There a folder called node_modules was committed on purpose. */
const inExport = (path: string) => /^([^/]+\/)?files\//.test(path);

/** What macOS and npm leave in a folder, which is never part of a site. */
export const isArchiveJunk = (path: string) =>
  isMacJunk(path) || (isToolFolder(path) && !inExport(path));

function placeInExport(path: string): ArchivePlace | null {
  if (path === ARCHIVE.info) return { kind: "info" };
  if (path.startsWith(ARCHIVE.files))
    return { kind: "file", path: path.slice(ARCHIVE.files.length) };
  const [, collection, part = "1"] =
    /^([a-z][a-z0-9_-]{0,62})(?:\.([2-9]|[1-9]\d{1,5}))?\.jsonl$/.exec(
      path.slice(ARCHIVE.data.length),
    ) ?? [];
  return collection ? { kind: "data", collection, part: Number(part) } : null;
}

/**
 * Tells what each file is, from the paths alone. They must be different and have no "./" in front.
 *
 * An archive may have everything in one folder. That is taken off only if the folder holds one of
 * `markers`, because a lone "assets/" is part of the paths.
 */
export function archiveLayout(
  all: string[],
  markers: string[] = [MANIFEST_PATH, ARCHIVE.info],
): ArchiveLayout {
  const paths = all.filter((path) => !isArchiveJunk(path));
  const folder = `${paths[0]?.split("/")[0]}/`;
  const wrapped =
    paths.every((path) => path.startsWith(folder)) &&
    markers.some((name) => paths.includes(folder + name));
  const top = wrapped ? folder : "";
  const has = (name: string) => paths.includes(top + name);
  const stray = paths.find(
    (path) =>
      path !== top + ARCHIVE.info &&
      !path.startsWith(top + ARCHIVE.files) &&
      !path.startsWith(top + ARCHIVE.data),
  );
  const places = new Map<string, ArchivePlace>();

  // A site may have a file called archive.json, but then its own site.json is beside it.
  if (
    !has(ARCHIVE.info) ||
    (stray && (has(MANIFEST_PATH) || !has(ARCHIVE.files + MANIFEST_PATH)))
  ) {
    for (const path of paths)
      if (!isToolFolder(path)) places.set(path, { kind: "file", path: path.slice(top.length) });
    return { ok: true, places };
  }
  if (stray)
    return {
      ok: false,
      problem: `"${stray}" has no place in an export. Remove it, or move it into ${ARCHIVE.files} if it belongs to the site.`,
    };

  const parts = new Map<string, Set<number>>();
  for (const path of paths) {
    const place = placeInExport(path.slice(top.length));
    if (!place)
      return {
        ok: false,
        problem: `"${path}" in the export is not a file of any collection. Export the site again.`,
      };
    places.set(path, place);
    if (place.kind === "data")
      parts.set(place.collection, (parts.get(place.collection) ?? new Set()).add(place.part));
  }
  for (const [collection, found] of parts)
    for (let part = 1; part <= found.size; part++)
      if (!found.has(part))
        return {
          ok: false,
          problem: `${dataPath(collection, part)} is missing from the export, and its documents with it. Export the site again.`,
        };
  return { ok: true, places };
}
