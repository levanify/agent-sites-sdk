/**
 * Runs first in the frame that holds the page. The frame has no address and no network, so what a
 * page asks its own site for is answered from the files, or by the view around the frame.
 */
import { findPath } from "@agent-sites/format/paths";
import {
  dataUrl,
  type FrameStart,
  type FromFrame,
  inlineUrls,
  resolvePath,
  type ToFrame,
  withoutQuery,
} from "./shared.ts";

const holder = document.getElementById("agent-sites-preview") as HTMLElement;
const { page, files, fallback } = JSON.parse(holder.textContent ?? "") as FrameStart;
holder.remove();
document.currentScript?.remove();

const tell = (message: FromFrame) => parent.postMessage(message, "*");
const fileAt = (path: string) => {
  const found = findPath((name) => Object.hasOwn(files, name), withoutQuery(path), fallback);
  return found ? files[found.path] : undefined;
};
/** Relative addresses resolve against the chat's page here, so undo that. */
const own = new URL(document.baseURI).origin;
const pathOf = (address: string) =>
  resolvePath(address.startsWith(`${own}/`) ? address.slice(own.length) : address, page);

const waiting = new Map<number, (answer: Response) => void>();
let asked = 0;
addEventListener("message", ({ source, data }: MessageEvent<ToFrame>) => {
  if (source !== parent) return;
  waiting.get(data.id)?.(
    new Response(data.body, {
      status: data.status,
      headers: { "content-type": "application/json" },
    }),
  );
  waiting.delete(data.id);
});

const answer = (status: number, body: unknown) => Response.json(body, { status });

async function sendData(path: string, method: string): Promise<Response> {
  if (method !== "GET" && method !== "HEAD")
    return answer(403, {
      error: { code: "forbidden", message: "This is a preview. Open the site to change anything." },
    });
  const { pathname, searchParams } = new URL(path, "https://site.invalid");
  const since = pathname === "/_sites/data" && searchParams.get("since");
  if (since) {
    // A preview shows how things are now. A page that knows that already hears nothing more.
    const known = Object.entries(JSON.parse(since) as Record<string, number>);
    if (known.every(([, revision]) => revision === 1)) return new Promise(() => {});
    return answer(200, { revisions: Object.fromEntries(known.map(([name]) => [name, 1])) });
  }
  const id = ++asked;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    tell({ kind: "data", id, path });
  });
}

const outside = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const path = pathOf(input instanceof Request ? input.url : String(input));
  if (!path) return outside(input, init);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (/^\/_sites\/(data|me)\b/.test(path)) return sendData(path, method);
  const file = fileAt(path);
  if (!file) return new Response("Not found", { status: 404 });
  const body =
    file.base64 === undefined
      ? file.text
      : Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
  return new Response(body, { headers: { "content-type": file.type } });
};

/** Lasts as long as the preview. The real one is closed to a frame without an address. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(String(key)) ?? null,
    setItem: (key, value) => void items.set(String(key), String(value)),
    removeItem: (key) => void items.delete(String(key)),
    clear: () => items.clear(),
  };
}
for (const name of ["localStorage", "sessionStorage"])
  Object.defineProperty(window, name, { value: memoryStorage() });

/** Images and media that the page has, or adds later, get the file itself in place of its address. */
function fill(element: Element) {
  for (const name of ["src", "poster"]) {
    const path = pathOf(element.getAttribute(name) ?? "data:");
    const file = path && element.tagName !== "SCRIPT" && fileAt(path);
    if (file) element.setAttribute(name, dataUrl(file));
  }
  const sources = element.getAttribute("srcset");
  if (sources && !sources.includes("data:"))
    element.setAttribute(
      "srcset",
      sources
        .split(/,\s+/)
        .map((source) => {
          const [address = "", ...size] = source.trim().split(/\s+/);
          const path = pathOf(address);
          const file = path && fileAt(path);
          return [file ? dataUrl(file) : address, ...size].join(" ");
        })
        .join(", "),
    );
  const style = element.getAttribute("style");
  if (style?.includes("url(")) {
    const inlined = inlineUrls(style, page, files);
    if (inlined !== style) element.setAttribute("style", inlined);
  }
}
new MutationObserver((changes) => {
  for (const { type, target, addedNodes } of changes) {
    if (type === "attributes") fill(target as Element);
    for (const node of addedNodes)
      if (node instanceof Element)
        for (const each of [node, ...node.querySelectorAll("[src], [srcset], [poster], [style]")])
          fill(each);
  }
}).observe(document, {
  subtree: true,
  childList: true,
  attributeFilter: ["src", "srcset", "poster", "style"],
});

// On window, so that the page's own listeners have had their say.
addEventListener("click", (event) => {
  const link = event.target instanceof Element && event.target.closest("a[href]");
  if (!link || event.defaultPrevented) return;
  event.preventDefault();
  const address = link.getAttribute("href") ?? "";
  if (address.startsWith("#")) {
    document.getElementById(decodeURIComponent(address.slice(1)))?.scrollIntoView();
    return;
  }
  const path = pathOf(address);
  if (path) tell({ kind: "open", path });
  else if (/^https?:/.test(address)) tell({ kind: "link", url: address });
});
addEventListener("submit", (event) => event.preventDefault());

addEventListener("securitypolicyviolation", ({ blockedURI }) => {
  if (/^https?:/.test(blockedURI) && !blockedURI.startsWith(own)) tell({ kind: "blocked" });
});

addEventListener("DOMContentLoaded", () => {
  const measure = () => tell({ kind: "height", height: document.documentElement.scrollHeight });
  new ResizeObserver(measure).observe(document.body);
  measure();
});
