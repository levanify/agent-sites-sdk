/** Which file answers a path. The chat preview takes this file into the browser, so it stays small. */
import { MANIFEST_PATH } from "./archive.ts";

export interface FoundPath {
  path: string;
  /** Found as `a/index.html`, whose relative links only work from `/a/`. */
  isFolder: boolean;
}

/** `/a` tries `a`, `a.html`, `a/index.html`, then the manifest's fallback. `/a/` the folder first. */
export function findPath(
  exists: (path: string) => boolean,
  pathname: string,
  fallback?: string | null,
): FoundPath | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname).slice(1).replace(/\/$/, "");
  } catch {
    return null;
  }
  const index = path ? `${path}/index.html` : "index.html";
  const candidates = pathname.endsWith("/")
    ? [index, path, `${path}.html`]
    : [path, `${path}.html`, index];
  if (fallback) candidates.push(fallback);
  const found = candidates.find(exists);
  return found === undefined ? null : { path: found, isFolder: found === index };
}

/** The same among the files of a version. */
export function findFile<Entry>(
  files: Record<string, Entry>,
  pathname: string,
  fallback?: string | null,
): (FoundPath & { entry: Entry }) | null {
  // site.json names data sources and their addresses, which are the editors' business.
  const served = (path: string) => path !== MANIFEST_PATH && Object.hasOwn(files, path);
  const found = findPath(served, pathname, fallback);
  return found && { ...found, entry: files[found.path] as Entry };
}
