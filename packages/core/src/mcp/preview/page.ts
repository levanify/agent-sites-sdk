/** Makes one document out of a page and the files it uses. */
import { joinModules } from "./modules.ts";
import {
  type FrameStart,
  inlineUrls,
  type PreviewFiles,
  resolvePath,
  withoutQuery,
} from "./shared.ts";

const named = (address: string | null, from: string) => {
  const path = address === null ? null : resolvePath(address, from);
  return path === null ? null : decodeURI(withoutQuery(path)).slice(1);
};

/** With what it imports. A sheet that imports itself is left out the second time. */
function styles(path: string, files: PreviewFiles, above: string[] = []): string {
  const css = files[path]?.text;
  if (css === undefined || above.includes(path)) return "";
  const imported = css.replace(
    /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?([^;]*);/g,
    (whole, address, media) => {
      const next = named(address, `/${path}`);
      if (next === null) return whole;
      const inner = styles(next, files, [...above, path]);
      return media.trim() ? `@media ${media.trim()} {\n${inner}\n}` : inner;
    },
  );
  return inlineUrls(imported, `/${path}`, files);
}

/** Script text can hold neither of these in HTML, and means the same without them. */
const inScript = (code: string) =>
  code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");

export function buildPage(html: string, start: FrameStart, frameScript: string): string {
  const { page, files } = start;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = (code: string) => {
    const element = doc.createElement("script");
    element.textContent = inScript(code);
    return element;
  };
  for (const base of doc.querySelectorAll("base")) base.remove();
  for (const link of doc.querySelectorAll("link[href]")) {
    const path = named(link.getAttribute("href"), page);
    if (path === null) continue;
    if (link.getAttribute("rel")?.toLowerCase() === "stylesheet") {
      const style = doc.createElement("style");
      const media = link.getAttribute("media");
      if (media) style.setAttribute("media", media);
      style.textContent = styles(path, files).replace(/<\/(style)/gi, "<\\/$1");
      link.replaceWith(style);
    } else link.remove();
  }
  for (const style of doc.querySelectorAll("style"))
    style.textContent = inlineUrls(style.textContent ?? "", page, files);

  const inline = new Map<string, string>();
  const modules: string[] = [];
  const deferred: HTMLScriptElement[] = [];
  const read = (path: string) => files[path]?.text;
  for (const element of doc.querySelectorAll("script")) {
    const address = element.getAttribute("src");
    const path = named(address, page);
    if (address !== null && path === null) continue;
    if (element.type === "module") {
      // Named as if it stood next to the page, so that its imports resolve.
      const name = path ?? `${page.slice(1).replace(/[^/]*$/, "")}inline-${inline.size}.js`;
      if (path === null) inline.set(name, element.textContent ?? "");
      modules.push(name);
      element.remove();
    } else if (path !== null) {
      const copy = script(read(path) ?? "");
      const waits = element.defer || element.async;
      element.replaceWith(...(waits ? [] : [copy]));
      if (waits) deferred.push(copy);
    }
  }
  doc.body.append(...deferred);
  if (modules.length) doc.body.append(...joinModules(modules, inline, read).map(script));

  const holder = doc.createElement("script");
  holder.type = "application/json";
  holder.id = "agent-sites-preview";
  holder.textContent = JSON.stringify(start).replace(/</g, "\\u003c");
  doc.head.prepend(holder, script(frameScript));
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}
