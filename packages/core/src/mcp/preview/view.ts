/**
 * What a chat shows for `preview_site`, as MCP Apps describes it: a page that talks to the chat with
 * JSON-RPC messages. The site itself runs in a frame inside, which can reach only this script.
 */
import { toolName } from "@agent-kit/product/panel";
import { findPath } from "@agent-sites/format/paths";
import { buildPage } from "./page.ts";
import type { FromFrame, PreviewFiles, ToFrame } from "./shared.ts";

/** Put here by build.ts. */
declare const FRAME_JS: string;

const TALLEST = 640;

interface HostContext {
  theme?: string;
  displayMode?: string;
  availableDisplayModes?: string[];
}
interface Shown {
  site_id: string;
  version: number;
  page: string;
  address: string;
}
interface Loaded {
  name: string;
  files: PreviewFiles;
  fallback: string | null;
  too_large: string[];
}
interface ToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: { text?: string }[];
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const title = byId("title");
const note = byId("note");
const openButton = byId<HTMLButtonElement>("open");
const enlargeButton = byId<HTMLButtonElement>("enlarge");
const question = byId("question");
const address = byId("address");
const agreeButton = byId<HTMLButtonElement>("agree");

const pending = new Map<number, { resolve(result: unknown): void; reject(error: Error): void }>();
let sent = 0;
const send = (message: object) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
const notify = (method: string, params: object = {}) => send({ method, params });
function request<T>(method: string, params: object): Promise<T> {
  const id = ++sent;
  send({ id, method, params });
  return new Promise<T>((resolve, reject) =>
    pending.set(id, { resolve: (result) => resolve(result as T), reject }),
  );
}

async function load<T>(shown: Shown, path?: string): Promise<T> {
  const { isError, structuredContent, content } = await request<ToolResult>("tools/call", {
    name: toolName("load_preview"),
    arguments: { site: shown.site_id, version: shown.version, ...(path && { path }) },
  });
  if (isError) throw new Error("The site could not be loaded.");
  // The Code tab of Claude hands over only the text.
  return (structuredContent ?? JSON.parse(content?.[0]?.text ?? "")) as T;
}

let shown: Shown | undefined;
let loaded: Loaded | undefined;
let frame: HTMLIFrameElement | undefined;

function say(text: string) {
  note.textContent = text;
  note.hidden = !text;
}

function showPage(path: string) {
  if (!shown || !loaded) return;
  const [pathname = "/"] = path.split(/[?#]/);
  const { files, fallback, too_large } = loaded;
  const found = findPath((name) => Object.hasOwn(files, name), pathname, fallback);
  const file = found && files[found.path];
  if (!found || !file?.text || !file.type.startsWith("text/html")) {
    say(`The preview has no page at ${pathname}.`);
    return;
  }
  shown = { ...shown, page: pathname };
  title.textContent = `${loaded.name}${pathname === "/" ? "" : ` ${pathname}`}`;
  say(
    too_large.length
      ? `Not shown because of their size: ${too_large.slice(0, 5).join(", ")}${too_large.length > 5 ? ` and ${too_large.length - 5} more` : ""}.`
      : "",
  );
  const page = found.isFolder && !pathname.endsWith("/") ? `${pathname}/` : pathname;
  const next = document.createElement("iframe");
  next.title = loaded.name;
  // Without allow-same-origin, the page can touch neither this script nor the chat.
  next.setAttribute("sandbox", "allow-scripts allow-forms");
  next.srcdoc = buildPage(file.text, { page, files, fallback }, FRAME_JS);
  frame?.remove();
  frame = next;
  document.body.append(next);
}

async function answerFrame(message: FromFrame, from: Window) {
  if (!shown) return;
  switch (message.kind) {
    case "data": {
      let answer: ToFrame;
      try {
        const result = await load<{ status: number; body: string }>(shown, String(message.path));
        answer = { id: message.id, status: result.status, body: result.body };
      } catch {
        const error = { code: "offline", message: "The chat did not answer. Open the site." };
        answer = { id: message.id, status: 502, body: JSON.stringify({ error }) };
      }
      from.postMessage(answer, "*");
      return;
    }
    case "open":
      showPage(String(message.path));
      return;
    case "link":
      askToOpen(String(message.url));
      return;
    case "height":
      frame?.style.setProperty("--height", `${Math.min(Number(message.height) || 0, TALLEST)}px`);
      return;
    case "blocked":
      say("Parts that come from other websites are not shown here. Open the site to see them.");
  }
}

/**
 * An address can carry what the site knows to anybody, and the site's own script can send this
 * message too. So it counts only just after a click or a key in the site, which counts for this page
 * as well, and then the person sees the address here. While they do, the site cannot change it.
 */
function askToOpen(url: string) {
  if (!navigator.userActivation.isActive || !question.hidden) return;
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) return;
  address.textContent = new URL(url).href;
  question.hidden = false;
  waitForCalm();
}

/** Longer than between two clicks of somebody who has not seen that something new is there. */
const CALM_MS = 1_000;
let calm: ReturnType<typeof setTimeout> | undefined;

/**
 * The site chooses when the question appears, and its size moves this page in the chat. So a click
 * that was meant for the site can land here, and "Open" works only once the question has stood still
 * under no clicks for a while.
 */
function waitForCalm() {
  clearTimeout(calm);
  agreeButton.disabled = true;
  calm = setTimeout(() => {
    agreeButton.disabled = false;
  }, CALM_MS);
}

const openLink = (url: string) =>
  request("ui/open-link", { url }).catch(() => say(`Open it yourself: ${url}`));

function useContext(context: HostContext) {
  if (context.theme) document.documentElement.dataset.theme = context.theme;
  if (context.availableDisplayModes)
    enlargeButton.hidden = !context.availableDisplayModes.includes("fullscreen");
  if (context.displayMode) {
    document.documentElement.dataset.mode = context.displayMode;
    enlargeButton.textContent = context.displayMode === "fullscreen" ? "Smaller" : "Larger";
  }
}

async function showResult({ isError, structuredContent }: ToolResult) {
  if (isError || !structuredContent) {
    say("There is nothing to show.");
    return;
  }
  shown = structuredContent as Shown;
  openButton.hidden = false;
  say("Loading…");
  try {
    loaded = await load<Loaded>(shown);
    showPage(shown.page);
  } catch {
    say("This chat could not load the preview. Open the site instead.");
  }
}

addEventListener("message", ({ source, data }: MessageEvent) => {
  if (frame && source === frame.contentWindow) {
    void answerFrame(data as FromFrame, frame.contentWindow as Window);
    return;
  }
  if (source !== parent || data?.jsonrpc !== "2.0") return;
  if (data.method === undefined) {
    const { resolve, reject } = pending.get(data.id) ?? {};
    pending.delete(data.id);
    if (data.error) reject?.(new Error(data.error.message));
    else resolve?.(data.result);
  } else if (data.method === "ui/notifications/tool-result") void showResult(data.params);
  else if (data.method === "ui/notifications/tool-cancelled") say("Stopped.");
  else if (data.method === "ui/notifications/host-context-changed") useContext(data.params);
  // Everything the chat asks for, such as ui/resource-teardown, needs an answer.
  else if (data.id !== undefined) send({ id: data.id, result: {} });
});

openButton.addEventListener("click", () => {
  if (!shown) return;
  const url = new URL(shown.address);
  // The site's own script can name a page, and `//elsewhere/` would be another website's address.
  url.pathname = shown.page;
  void openLink(url.href);
});
question.addEventListener("pointerdown", () => {
  if (agreeButton.disabled) waitForCalm();
});
agreeButton.addEventListener("click", () => {
  question.hidden = true;
  void openLink(address.textContent ?? "");
});
byId("cancel").addEventListener("click", () => {
  question.hidden = true;
});
enlargeButton.addEventListener("click", () => {
  const mode = document.documentElement.dataset.mode === "fullscreen" ? "inline" : "fullscreen";
  void request<{ mode: string }>("ui/request-display-mode", { mode }).then(
    ({ mode }) => useContext({ displayMode: mode }),
    () => {},
  );
});
new ResizeObserver(() => {
  waitForCalm();
  notify("ui/notifications/size-changed", {
    width: document.documentElement.scrollWidth,
    height: Math.ceil(document.documentElement.getBoundingClientRect().height),
  });
}).observe(document.documentElement);

void request<{ hostContext?: HostContext }>("ui/initialize", {
  protocolVersion: "2026-01-26",
  appInfo: { name: "agent-sites-preview", version: "1" },
  appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
}).then(({ hostContext }) => {
  useContext(hostContext ?? {});
  notify("ui/notifications/initialized");
});
