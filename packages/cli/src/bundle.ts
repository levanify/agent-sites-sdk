/** What someone wants to bring in, whatever they have. */
import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { MANIFEST_PATH, parseManifest } from "@agent-sites/format";
import { Effect, Result } from "effect";
import { asExport, unpack } from "./archive.ts";
import { type Finding, hostingBindings } from "./checks.ts";
import { type Archive, type Files, plain } from "./contents.ts";
import { pageTitle, wholePage } from "./convert.ts";
import { ifThere, onDisk } from "./disk.ts";
import { type CliError, usage } from "./errors.ts";
import { kindOf, readFolder } from "./folder.ts";
import { isHidden } from "./names.ts";

/** Whatever someone has: an export, a page saved from another tool, or a folder of built files. */
export const readBundle = Effect.fn("readBundle")(function* (path: string) {
  const kind = yield* kindOf(path);
  if (kind === "missing") return yield* usage(`There is nothing at ${path}.`);
  if (kind === "empty") return yield* usage(`${path} is empty.`);

  if (kind === "file") {
    if (/\.(tar\.gz|tgz)$/i.test(path)) {
      const bundle = yield* unpack(yield* onDisk(() => readFile(path)));
      if (bundle.info) return found(bundle, []);
      return yield* Effect.fromResult(describeFolder(path, bundle.files, []));
    }
    if (/\.html?$/i.test(path)) {
      const html = yield* readText(path);
      const title = pageTitle(html) ?? basename(path, extname(path));
      const page = new TextEncoder().encode(wholePage(html, title));
      return found(plain(new Map([["index.html", page]])), [], title);
    }
    return yield* usage(
      /\.zip$/i.test(path)
        ? `Unzip ${path} first, then import the folder.`
        : /\.[jt]sx$/i.test(path)
          ? `${path} is source code that a browser cannot run. Ask the tool that made it for a single HTML file, or build it and import the output folder.`
          : `${path} is not a .tar.gz, an .html page or a folder.`,
    );
  }
  const { files, links } = yield* readFolder(path);
  const exported = yield* Effect.fromResult(asExport(files));
  if (exported) return found(exported, linkFindings(links));
  const settings = yield* ifThere(() => readFile(join(path, HOSTING)));
  if (settings) files.set(HOSTING, settings);
  return yield* Effect.fromResult(describeFolder(path, files, links));
});

interface Found {
  bundle: Archive;
  findings: Finding[];
  title: string | undefined;
}
const found = (bundle: Archive, findings: Finding[], title?: string): Found => ({
  ...{ bundle, findings, title },
});

const HOSTING = ".openai/hosting.json";

function describeFolder(path: string, all: Files, links: string[]): Result.Result<Found, CliError> {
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
    return Result.fail(
      usage(
        built
          ? `${path} holds source code and a built site. Import the built one: agent-sites import ${join(path, built)}`
          : `${path} holds source code that has to be built first (often "npm run build"). Then import the folder it makes, usually ${join(path, "dist")}.`,
      ),
    );
  const manifest = files.get(MANIFEST_PATH);
  const parsed = manifest && parseManifest(new TextDecoder().decode(manifest));
  const title = (parsed?.ok && parsed.manifest.name) || (page && pageTitle(page)) || undefined;
  const findings = [...(lost ? [lost] : []), ...linkFindings(links)];
  return Result.succeed(found(plain(files), findings, title));
}

export const linkFindings = (links: string[]): Finding[] =>
  links.map((path) => ({
    level: "error",
    path,
    message:
      "This is a symbolic link, which could lead anywhere on this computer. Put the file itself here.",
  }));

export const readText = (path: string) =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: () => usage(`Could not read ${path}.`),
  });
