/** The files of a site by their names and content, without touching the disk. */
import { createHash } from "node:crypto";
import { pathProblem } from "@agent-sites/format";
import { Result } from "effect";
import type { Files } from "./contents.ts";
import { type CliError, failed } from "./errors.ts";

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
  path.split("/").some((part) => {
    // What some disk could take for the same name. Too much is safe: it only hides more.
    const name = part
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .normalize("NFKD")
      .toLowerCase();
    return name === "node_modules" || (name.startsWith(".") && part !== ".well-known");
  });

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

/** The note itself, as a file to write with `replaceFiles`. */
export const linkFile = (link: Omit<Link, "files">, files: Files): [string, string] => [
  LINK,
  `${JSON.stringify({ ...link, files: Object.fromEntries(hashes(files)) }, null, 2)}\n`,
];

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

export function checkName(path: string): Result.Result<string, CliError> {
  const problem = diskProblem(path);
  return problem
    ? Result.fail(failed(`The site has a file "${path}", which ${problem}.`))
    : Result.succeed(path);
}
