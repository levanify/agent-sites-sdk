/**
 * Sites on disk: a folder of files, and the note that says which site it is. The folder may come
 * from a stranger, note included, and the paths in it from any server. So nothing in it is written
 * or deleted except by `replaceFiles`, which stays inside the folder and off files that are not ours.
 */
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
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
  files: Map<string, string>;
}

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Hidden files are never part of a site: they hold editor settings, keys and git. The same rule for
 * reading and writing means a site cannot plant a `.git/hooks` or `.claude` file on your disk either.
 */
export const isHidden = (path: string) =>
  path.split("/").some((part) => {
    // What some disk could take for the same name. Too much is safe: it only hides more.
    const name = part
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .normalize("NFKD")
      .toLowerCase();
    return name === "node_modules" || (name.startsWith(".") && part !== ".well-known");
  });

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

/** The note itself, as a file to write with `replaceFiles`. */
export const linkFile = (link: Omit<Link, "files">, files: Files): [string, string] => [
  LINK,
  `${JSON.stringify({ ...link, files: Object.fromEntries(hashes(files)) }, null, 2)}\n`,
];

const hashes = (files: Files) => new Map([...files].map(([path, bytes]) => [path, sha256(bytes)]));

/** Paths that differ between the folder and what it was last the same as. */
export function changedSince(link: Link, files: Files): string[] {
  const now = hashes(files);
  return [...new Set([...link.files.keys(), ...now.keys()])]
    .filter((path) => link.files.get(path) !== now.get(path))
    .sort();
}

export const sameFiles = (a: Files, b: Files) =>
  a.size === b.size &&
  [...a].every(([path, bytes]) => {
    const other = b.get(path);
    return other !== undefined && Buffer.compare(bytes, other) === 0;
  });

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

interface Ours {
  /** Files that may be replaced. Anything else that is there already belongs to the person. */
  ours: Iterable<string>;
  /** Files to delete. */
  gone?: string[];
}

/**
 * Throws if writing `paths` would touch anything that is not ours. A disk decides for itself which
 * names are the same (on a Mac also "ss" and "ß"), so each path is looked up on the disk, and what
 * is found has to have exactly that name.
 */
export async function checkRoom(folder: string, paths: Iterable<string>, { ours, gone }: Ours) {
  const replaceable = new Set(ours);
  const leaving = new Set(gone);
  const listings = new Map<string, Promise<string[]>>();
  const list = (directory: string) => {
    const names = listings.get(directory) ?? readdir(join(folder, directory));
    listings.set(directory, names);
    return names;
  };
  const at = (path: string) => lstat(join(folder, path), { bigint: true }).catch(() => null);
  const under = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);

  /** The name by which the folder lists what the disk finds under this name. */
  async function listedAs(directory: string, name: string) {
    const names = await list(directory);
    if (names.includes(name)) return name;
    const found = await at(under(directory, name));
    for (const other of names) {
      const stats = await at(under(directory, other));
      if (stats?.ino === found?.ino && stats?.dev === found?.dev) return other;
    }
    return name;
  }
  /** Whether `gone` takes it away, for a folder with all that is in it. */
  async function leaves(path: string): Promise<boolean> {
    if (!(await at(path))?.isDirectory()) return leaving.has(path);
    const names = await list(path);
    for (const name of names) if (!(await leaves(under(path, name)))) return false;
    return names.length > 0;
  }
  async function blocker(path: string): Promise<string | null> {
    const parts = path.split("/");
    let directory = "";
    for (const [index, part] of parts.entries()) {
      const stats = await at(under(directory, part));
      if (!stats) return null;
      const name = await listedAs(directory, part);
      const found = under(directory, name);
      if (await leaves(found)) return null;
      const isLast = index === parts.length - 1;
      const fits = isLast ? stats.isFile() && replaceable.has(path) : stats.isDirectory();
      if (name !== part || !fits) return found;
      directory = found;
    }
    return null;
  }

  for (const path of leaving) await locate(folder, path);
  const inTheWay = new Set<string>();
  for (const path of paths) {
    await locate(folder, path);
    const found = await blocker(path);
    if (found) inTheWay.add(found);
  }
  if (inTheWay.size)
    throw new CliError(
      "conflict",
      `These are in the way in ${folder}, and were not put there by this command:\n${[...inTheWay].map((path) => `  ${path}`).join("\n")}\nNothing was written. Move or rename them, or use another folder.`,
      { inTheWay: [...inTheWay] },
    );
}

/**
 * Deletes `gone` and writes `files`, or throws before it changes anything. The files are written to
 * a new folder on the same disk first: if two of their names are one to this disk, one is missing
 * there afterwards.
 */
export async function replaceFiles(
  folder: string,
  files: Map<string, Uint8Array | string>,
  owned: Ours,
) {
  await checkRoom(folder, files.keys(), owned);
  const made = await mkdir(folder, { recursive: true });
  // Hidden, so it is never part of the site if this is cut off.
  const staging = await mkdtemp(join(folder, ".agent-sites-"));
  try {
    for (const [path, content] of files) {
      await mkdir(dirname(join(staging, path)), { recursive: true });
      await writeFile(join(staging, path), content);
    }
    const listed = (await readdir(staging, { recursive: true })).map((path) =>
      path.split(sep).join("/"),
    );
    const stored = new Set(listed);
    const lost = [...files.keys()].filter((path) => !stored.has(path));
    if (lost.length)
      throw new CliError(
        "failed",
        `This disk cannot tell these names from others in the site, for example because it ignores upper and lower case:\n${lost.map((path) => `  ${path}`).join("\n")}\nNothing was changed. Rename them in the site first; any connected agent can do that.`,
      );
    for (const path of owned.gone ?? []) await remove(folder, path);
    for (const path of files.keys()) {
      const target = await locate(folder, path);
      await mkdir(dirname(target), { recursive: true });
      await rename(join(staging, path), target);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
    if (made) await rmdir(folder).catch(() => {}); // Only goes if nothing was put in it.
  }
}

/** Also removes the folders that this leaves empty: a new version may have a file by that name. */
async function remove(folder: string, path: string) {
  await rm(await locate(folder, path), { force: true });
  const parts = path.split("/");
  while (parts.pop() && parts.length)
    try {
      await rmdir(join(folder, ...parts));
    } catch {
      return; // Not empty.
    }
}
