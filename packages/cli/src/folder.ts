/** Sites on disk: a folder of files, and the note that says which site it is. */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { pathProblem } from "@agent-sites/format";
import type { Files } from "./archive.ts";
import { CliError, UsageError } from "./errors.ts";

/** Written by `pull`, `push` and `create`. Never uploaded. */
const LINK = ".agent-sites.json";

export interface Link {
  server: string;
  site: string;
  slug: string;
  /** The version this folder was last the same as. */
  version: number;
  /** Path -> SHA-256 at that version, to tell what has changed here since. */
  files: Record<string, string>;
}

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Hidden files are never part of a site: they hold editor settings, keys and git. The same rule for
 * reading and writing means a site cannot plant a `.git/hooks` or `.claude` file on your disk either.
 */
export const isHidden = (path: string) =>
  path.split("/").some((part) => part.startsWith(".") && part !== ".well-known") ||
  path.split("/").includes("node_modules");

/** `links` are symbolic links, which are left out: one could point at anything on this machine. */
export async function readFolder(folder: string): Promise<{ files: Files; links: string[] }> {
  const files: Files = new Map();
  const links: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      const path = relative(folder, full).split(sep).join("/");
      if (isHidden(path)) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.set(path, await readFile(full));
      else if (entry.isSymbolicLink()) links.push(path);
    }
  };
  await walk(folder);
  return { files: new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))), links };
}

export async function kindOf(path: string): Promise<"file" | "folder" | "empty" | "missing"> {
  const stats = await lstat(path).catch(() => null);
  if (!stats) return "missing";
  if (!stats.isDirectory()) return "file";
  return (await readdir(path)).length ? "folder" : "empty";
}

export async function readLink(folder: string): Promise<Link | null> {
  const text = await readFile(join(folder, LINK), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const link = JSON.parse(text) as Link;
    if (link.server && link.site && link.files) return link;
  } catch {}
  throw new CliError(
    "failed",
    `${join(folder, LINK)} is damaged. Pull the site into a new folder.`,
  );
}

export async function needLink(folder: string): Promise<Link> {
  const link = await readLink(folder);
  if (link) return link;
  throw new UsageError(
    `${folder} does not belong to a site yet. Make one from it with "agent-sites create ${folder}", or get an existing one with "agent-sites pull <site>".`,
  );
}

export const writeLink = (folder: string, link: Omit<Link, "files">, files: Files) =>
  writeFile(join(folder, LINK), `${JSON.stringify({ ...link, files: hashes(files) }, null, 2)}\n`);

export const hashes = (files: Files): Record<string, string> =>
  Object.fromEntries([...files].map(([path, bytes]) => [path, sha256(bytes)]));

/** Paths that differ between the folder and what it was last the same as. */
export function changedSince(link: Link, files: Files): string[] {
  const now = hashes(files);
  return [...new Set([...Object.keys(link.files), ...Object.keys(now)])]
    .filter((path) => link.files[path] !== now[path])
    .sort();
}

/** Paths come from a server, so they are checked again before they touch this disk. */
export async function writeFiles(folder: string, files: Files) {
  for (const [path, bytes] of files) {
    const problem = pathProblem(path);
    if (problem) throw new CliError("failed", `The site has a file "${path}", which ${problem}.`);
    const target = join(folder, ...path.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

export const removeFiles = (folder: string, paths: string[]) =>
  Promise.all(paths.map((path) => rm(join(folder, ...path.split("/")), { force: true })));
