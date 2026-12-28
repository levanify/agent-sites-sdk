/** Which file answers a path. Also used in the chat preview, so nothing is imported here. */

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
