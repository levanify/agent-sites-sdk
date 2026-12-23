/**
 * Sites on disk: a folder of files, and the note that says which site it is. The folder may come
 * from a stranger, note included, and the paths in it from any server. So nothing is written or
 * deleted except through `writeFiles` and `removeFiles`, which stay inside the folder.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { pathProblem } from "@agent-sites/format";
import type { Files } from "./archive.ts";
import { CliError, UsageError } from "./errors.ts";

/** Written by `pull`, `push` and `create`. Never uploaded. */
export const LINK = ".agent-sites.json";

export interface Link {
  server: string;
  site: string;
  slug: string;
  /** The version this folder was last the same as. */
  version: number;
  /** Path -> SHA-256 at that version, to tell what has changed here since. */
  files: Map<string, string>;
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

/** `links` are symbolic links, which are not followed: one could point at anything on this machine. */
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
  const text = await readFile(await locate(folder, LINK), "utf8").catch(() => null);
  if (text === null) return null;
  const damaged = (why: string) =>
    new CliError("failed", `${join(folder, LINK)} ${why}. Pull the site into a new folder.`);
  let link: Record<string, unknown>;
  try {
    link = { ...JSON.parse(text) };
  } catch {
    throw damaged("is damaged");
  }
  const { server, site, slug, version, files } = link;
  if (
    typeof server !== "string" ||
    typeof site !== "string" ||
    typeof slug !== "string" ||
    typeof version !== "number" ||
    typeof files !== "object" ||
    files === null
  )
    throw damaged("is damaged");
  for (const path of Object.keys(files)) {
    const problem = diskProblem(path) ?? (isHidden(path) && "is hidden");
    if (problem) throw damaged(`lists "${path}", which ${problem}`);
  }
  // A hash that is not one matches no file, so its file counts as changed.
  return { server, site, slug, version, files: new Map(Object.entries(files)) };
}

export async function needLink(folder: string): Promise<Link> {
  const link = await readLink(folder);
  if (link) return link;
  throw new UsageError(
    `${folder} does not belong to a site yet. Make one from it with "agent-sites create ${folder}", or get an existing one with "agent-sites pull <site>".`,
  );
}

export const writeLink = (folder: string, link: Omit<Link, "files">, files: Files) =>
  writeFiles(
    folder,
    new Map([
      [LINK, `${JSON.stringify({ ...link, files: Object.fromEntries(hashes(files)) }, null, 2)}\n`],
    ]),
  );

const hashes = (files: Files) => new Map([...files].map(([path, bytes]) => [path, sha256(bytes)]));

/** Paths that differ between the folder and what it was last the same as. */
export function changedSince(link: Link, files: Files): string[] {
  const now = hashes(files);
  return [...new Set([...link.files.keys(), ...now.keys()])]
    .filter((path) => link.files.get(path) !== now.get(path))
    .sort();
}

/** Whether writing `theirs` would replace a file of ours that has another name or is in its place. */
export function inTheWay(theirs: Iterable<string>): (ours: string) => boolean {
  // Many disks do not tell NOTES from notes.
  const fold = (path: string) => `${path.normalize("NFC").toLowerCase()}/`;
  const taken = [...theirs].map(fold);
  return (ours) => {
    const path = fold(ours);
    return taken.some((other) => other.startsWith(path) || path.startsWith(other));
  };
}

/** Why a path that is fine on a server cannot be used on a disk, or null. */
export function diskProblem(path: string, platform: string = process.platform): string | null {
  const problem = pathProblem(path);
  if (problem) return problem;
  if (/^[a-z]:/i.test(path)) return "must not start with a drive letter";
  // Windows reads a:b as a stream of a, drops dots and spaces at the end, knows .git as GIT~1, and
  // has devices such as NUL in every folder.
  const odd = /[<>:"|?*]|[. ]$|~\d|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
  if (platform === "win32" && path.split("/").some((part) => odd.test(part)))
    return "is not a name that Windows can store";
  return null;
}

export function checkName(path: string) {
  const problem = diskProblem(path);
  if (problem) throw new CliError("failed", `The site has a file "${path}", which ${problem}.`);
}

/** Where a path is in the folder. Refuses one that a symbolic link takes somewhere else. */
async function locate(folder: string, path: string): Promise<string> {
  checkName(path);
  let place = folder;
  for (const part of path.split("/")) {
    place = join(place, part);
    if ((await lstat(place).catch(() => null))?.isSymbolicLink())
      throw new CliError(
        "failed",
        `${place} is a symbolic link, which could lead anywhere on this computer. Remove it, or use a new folder.`,
      );
  }
  return place;
}

/** Throws if any of the paths leads out of the folder. For checking all of them before the first change. */
export async function checkPaths(folder: string, paths: Iterable<string>) {
  for (const path of paths) await locate(folder, path);
}

export async function writeFiles(folder: string, files: Map<string, Uint8Array | string>) {
  for (const [path, content] of files) {
    const target = await locate(folder, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

/** Also removes the folders that this leaves empty: a new version may have a file by that name. */
export async function removeFiles(folder: string, paths: string[]) {
  for (const path of paths) {
    await rm(await locate(folder, path), { force: true });
    const parts = path.split("/");
    while (parts.pop() && parts.length)
      if (
        !(await rmdir(join(folder, ...parts)).then(
          () => true,
          () => false,
        ))
      )
        break;
  }
}
