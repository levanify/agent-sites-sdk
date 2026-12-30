/** What someone wants to bring in, whatever they have. */
import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { MANIFEST_PATH, parseManifest } from "@agent-sites/format";
import { type Archive, asExport, type Files, plain, unpack } from "./archive.ts";
import { type Finding, hostingBindings } from "./checks.ts";
import { pageTitle, wholePage } from "./convert.ts";
import { UsageError } from "./errors.ts";
import { isHidden, kindOf, readFolder } from "./folder.ts";

/** Whatever someone has: an export, a page saved from another tool, or a folder of built files. */
export async function readBundle(
  path: string,
): Promise<{ bundle: Archive; findings: Finding[]; title?: string | undefined }> {
  const kind = await kindOf(path);
  if (kind === "missing") throw new UsageError(`There is nothing at ${path}.`);
  if (kind === "empty") throw new UsageError(`${path} is empty.`);

  if (kind === "file") {
    if (/\.(tar\.gz|tgz)$/i.test(path)) {
      const bundle = await unpack(await readFile(path));
      return bundle.info ? { bundle, findings: [] } : describeFolder(path, bundle.files, []);
    }
    if (/\.html?$/i.test(path)) {
      const html = await readText(path);
      const title = pageTitle(html) ?? basename(path, extname(path));
      const page = new TextEncoder().encode(wholePage(html, title));
      return {
        bundle: plain(new Map([["index.html", page]])),
        findings: [],
        title,
      };
    }
    throw new UsageError(
      /\.zip$/i.test(path)
        ? `Unzip ${path} first, then import the folder.`
        : /\.[jt]sx$/i.test(path)
          ? `${path} is source code that a browser cannot run. Ask the tool that made it for a single HTML file, or build it and import the output folder.`
          : `${path} is not a .tar.gz, an .html page or a folder.`,
    );
  }
  const { files, links } = await readFolder(path);
  const exported = asExport(files);
  if (exported) return { bundle: exported, findings: linkFindings(links) };
  const settings = await readFile(join(path, HOSTING)).catch(() => null);
  if (settings) files.set(HOSTING, settings);
  return describeFolder(path, files, links);
}

const HOSTING = ".openai/hosting.json";

function describeFolder(path: string, all: Files, links: string[]) {
  const settings = all.get(HOSTING);
  const lost = settings && hostingBindings(settings);
  const files: Files = new Map([...all].filter(([name]) => !isHidden(name)));
  const page = files.get("index.html") && new TextDecoder().decode(files.get("index.html"));
  const built = ["dist/client", "dist", "build", "out", "public"].find((folder) =>
    files.has(`${folder}/index.html`),
  );
  const isSource = page
    ? /<script[^>]+src=["'][^"']+\.(tsx?|jsx)["']/i.test(page)
    : files.has("package.json") || built !== undefined;
  if (isSource)
    throw new UsageError(
      built
        ? `${path} holds source code and a built site. Import the built one: agent-sites import ${join(path, built)}`
        : `${path} holds source code that has to be built first (often "npm run build"). Then import the folder it makes, usually ${join(path, "dist")}.`,
    );
  const manifest = files.get(MANIFEST_PATH);
  const parsed = manifest && parseManifest(new TextDecoder().decode(manifest));
  return {
    bundle: plain(files),
    findings: [...(lost ? [lost] : []), ...linkFindings(links)],
    title: (parsed?.ok && parsed.manifest.name) || (page && pageTitle(page)) || undefined,
  };
}

export const linkFindings = (links: string[]): Finding[] =>
  links.map((path) => ({
    level: "error",
    path,
    message:
      "This is a symbolic link, which could lead anywhere on this computer. Put the file itself here.",
  }));

export async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new UsageError(`Could not read ${path}.`);
  }
}
