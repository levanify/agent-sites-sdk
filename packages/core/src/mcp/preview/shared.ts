/** What the preview's two halves tell each other. This and the rest of the folder run in a browser. */

/** As `load_preview` sends them. A file is text, or base64. */
export interface PreviewFile {
  type: string;
  text?: string;
  base64?: string;
}
export type PreviewFiles = Record<string, PreviewFile>;

/** Handed to the page's frame when it is made. */
export interface FrameStart {
  /** Path of the page, such as `/days/`. */
  page: string;
  files: PreviewFiles;
  fallback: string | null;
}

/** From the page's frame. It runs code that anyone may have written, so each is checked again. */
export type FromFrame =
  | { kind: "data"; id: number; path: string }
  | { kind: "open"; path: string }
  | { kind: "link"; url: string }
  | { kind: "height"; height: number }
  | { kind: "blocked" };

export interface ToFrame {
  id: number;
  status: number;
  body: string;
}

/** Stands for the site's address, which the preview has no use for. */
const SITE = "https://site.invalid";

/**
 * The path that an address on the site means when used on `page`; null when it is somewhere else.
 * With `bare: false`, a name without `/` or `./` is a package and not a path.
 */
export function resolvePath(
  address: string,
  page: string,
  { bare = true }: { bare?: boolean } = {},
): string | null {
  if (!bare && !/^(\.{0,2}\/|https?:)/.test(address)) return null;
  try {
    const url = new URL(address, SITE + page);
    return url.origin === SITE ? url.pathname + url.search : null;
  } catch {
    return null;
  }
}

export const withoutQuery = (path: string) => path.replace(/[?#].*$/, "");

export const dataUrl = ({ type, text, base64 }: PreviewFile) =>
  base64 === undefined
    ? `data:${type},${encodeURIComponent(text ?? "")}`
    : `data:${type};base64,${base64}`;

/** Every `url(...)` in CSS that names a file of the site becomes that file. */
export const inlineUrls = (css: string, from: string, files: PreviewFiles) =>
  css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/g, (whole, a, b, c) => {
    const path = resolvePath(a ?? b ?? c, from);
    const file = path && files[decodeURI(withoutQuery(path)).slice(1)];
    return file ? `url("${dataUrl(file)}")` : whole;
  });
