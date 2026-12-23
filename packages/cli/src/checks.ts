/** Things in a folder that will not work once it is a site here, said so a person or agent can act. */
import { LIMITS, MANIFEST_PATH, parseManifest, pathProblem } from "@agent-sites/format";
import type { Files } from "./archive.ts";

export interface Finding {
  /** An error stops the site from being saved. A warning means part of it will not work. */
  level: "error" | "warning";
  path: string;
  /** From 1. Left out when it is about the whole file. */
  line?: number;
  message: string;
}

export const describeFinding = ({ level, path, line, message }: Finding) =>
  `${level}: ${path}${line ? `:${line}` : ""}  ${message}`;

const TEXT = /\.(html?|[cm]?jsx?|[cm]?tsx?|css|svg|vue|svelte|astro)$/i;

const PATTERNS: { find: RegExp; message: string }[] = [
  {
    find: /\b(?:window|globalThis|self)\.storage\b/,
    message:
      "window.storage only exists in Claude artifacts. Keep the data in a collection and use /_sites/client.js.",
  },
  {
    find: /\b(?:window|globalThis|self)\.claude\b|(?<![\w.$])claude\.(?:complete|use|sendPrompt)\s*\(/,
    message:
      "window.claude only exists in Claude artifacts. A page here cannot call a model; remove this, or fetch the result with a source.",
  },
  {
    find: /\b(?:window|globalThis|self)\.cowork\b|(?<![\w.$])cowork\.\w+\s*\(/,
    message:
      "window.cowork only exists in Claude. Fetch the data with a source in site.json, or have an agent write it to a collection.",
  },
  {
    find: /navigator\.serviceWorker\.register/,
    message: "Service workers are refused. The page works without it; remove the registration.",
  },
  {
    find: /\bfetch\s*\(\s*["'`]\/(?!_sites\/)(?:api|\.netlify|functions)\//,
    message:
      "This calls an API route of the old site. There is no server code here; use a collection or a source.",
  },
  {
    find: /export\s+default\s*\{[^}]{0,300}?\b(?:async\s+)?fetch\s*[(:]|addEventListener\(\s*["']fetch["']/,
    message: "This is server code (a Worker). It will be stored as a file but never run.",
  },
];

/** Places a page loads something from: the host is the first group that matched. */
const OUTSIDE =
  /(?:<(?:script|img|iframe|audio|video|source|embed)\b[^>]*?\bsrc\s*=\s*["']?|<link\b[^>]*?\bhref\s*=\s*["']?|\bfrom\s*["']|\bimport\s*\(?\s*["']|@import\s+(?:url\()?["']?|\burl\(\s*["']?|\bfetch\s*\(\s*["'`]|"(?:[^"\n]{1,100})"\s*:\s*"(?=https:\/\/(?:esm\.sh|cdn|unpkg)))(?:https?:)?\/\/([a-z0-9.-]+\.[a-z]{2,})/gi;

const SERVER_FILES =
  /(^|\/)(_worker\.js|wrangler\.(toml|jsonc?)|netlify\.toml|vercel\.json|Dockerfile)$|\.(php|py|rb|jsp|aspx)$|(^|\/)(functions|api|server)\/.+\.[cm]?[jt]s$/;

export function findProblems(files: Files): Finding[] {
  const findings: Finding[] = [];
  const add = (level: Finding["level"], path: string, message: string, line?: number) =>
    findings.push({ level, path, message, ...(line && { line }) });

  const manifestFile = files.get(MANIFEST_PATH);
  const parsed = manifestFile && parseManifest(new TextDecoder().decode(manifestFile));
  if (!parsed) add("error", MANIFEST_PATH, "There is no site.json, so this is not a site yet.");
  else if (!parsed.ok) for (const problem of parsed.problems) add("error", MANIFEST_PATH, problem);
  const hosts = parsed?.ok ? parsed.manifest.hosts : [];

  if (!files.has("index.html"))
    add("warning", "index.html", "There is no index.html, so the site's address shows nothing.");
  if (files.size > LIMITS.filesPerSite)
    add("error", ".", `${files.size} files; a site can have ${LIMITS.filesPerSite}.`);
  const total = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0);
  if (total > LIMITS.siteBytes)
    add("error", ".", `${megabytes(total)}; a site can have ${megabytes(LIMITS.siteBytes)}.`);

  for (const [path, bytes] of files) {
    const problem = pathProblem(path);
    if (problem) add("error", path, `The path ${problem}.`);
    if (bytes.length > LIMITS.fileBytes)
      add(
        "error",
        path,
        `${megabytes(bytes.length)}; a file can have ${megabytes(LIMITS.fileBytes)}.`,
      );
    if (SERVER_FILES.test(path))
      add("warning", path, "This looks like server code or its settings. It is not run here.");
    if (!TEXT.test(path)) continue;
    const text = new TextDecoder().decode(bytes);
    const lineAt = (index: number) => text.slice(0, index).split("\n").length;
    for (const { find, message } of PATTERNS) {
      const match = find.exec(text);
      if (match) add("warning", path, message, lineAt(match.index));
    }
    const seen = new Set(hosts);
    for (const match of text.matchAll(OUTSIDE)) {
      const host = (match[1] as string).toLowerCase();
      if (seen.has(host)) continue;
      seen.add(host);
      add(
        "warning",
        path,
        `Loads from ${host}, which browsers will block. Copy it into the site, or add "${host}" to "hosts" in site.json and approve it in the console.`,
        lineAt(match.index),
      );
    }
  }
  return findings.sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
}

/** Settings ChatGPT Sites keeps beside the code. Null when there is nothing to lose. */
export function hostingBindings(bytes: Uint8Array): Finding | null {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  const lost = Object.entries({ d1: "a database (D1)", r2: "file storage (R2)" })
    .filter(([key]) => config[key])
    .map(([, what]) => what);
  if (!lost.length) return null;
  return {
    level: "warning",
    path: ".openai/hosting.json",
    message: `The ChatGPT site uses ${lost.join(" and ")}. That does not come along: export its data and bring it in with --data, and let the page use a collection.`,
  };
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
