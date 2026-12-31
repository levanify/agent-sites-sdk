/**
 * Sites on disk: a folder of files, and the note that says which site it is. The folder may come
 * from a stranger, note included, and the paths in it from any server. So nothing in it is written
 * or deleted except by `replaceFiles`, which stays inside the folder and off files that are not ours.
 */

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
import { Effect } from "effect";
import type { Files } from "./contents.ts";
import { ifThere, onDisk } from "./disk.ts";
import { type CliError, failed, failure, usage } from "./errors.ts";
import { isObject, parseObject } from "./json.ts";
import { checkName, diskProblem, isHidden, LINK, type Link } from "./names.ts";

/** `links` are symbolic links, which are not followed: one could point at anything on this machine. */
export const readFolder = Effect.fn("readFolder")(function* (folder: string) {
  const files: Files = new Map();
  const links: string[] = [];
  const walk = (directory: string): Effect.Effect<void, CliError> =>
    Effect.gen(function* () {
      for (const entry of yield* onDisk(() => readdir(directory, { withFileTypes: true }))) {
        const full = join(directory, entry.name);
        const path = relative(folder, full).split(sep).join("/");
        if (isHidden(path)) continue;
        if (entry.isDirectory()) yield* walk(full);
        else if (entry.isFile()) files.set(path, yield* onDisk(() => readFile(full)));
        else if (entry.isSymbolicLink()) links.push(path);
      }
    });
  yield* walk(folder);
  return { files: new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))), links };
});

export const kindOf = Effect.fn("kindOf")(function* (path: string) {
  const stats = yield* ifThere(() => lstat(path));
  if (!stats) return "missing";
  if (!stats.isDirectory()) return "file";
  return (yield* onDisk(() => readdir(path))).length ? "folder" : "empty";
});

export const readLink = Effect.fn("readLink")(function* (folder: string) {
  const place = yield* locate(folder, LINK);
  const text = yield* ifThere(() => readFile(place, "utf8"));
  if (text === null) return null;
  const damaged = (why: string) =>
    failed(`${join(folder, LINK)} ${why}. Pull the site into a new folder.`);
  const { server, site, slug, version, files } = parseObject(text) ?? {};
  if (
    typeof server !== "string" ||
    typeof site !== "string" ||
    typeof slug !== "string" ||
    typeof version !== "number" ||
    !isObject(files)
  )
    return yield* damaged("is damaged");
  for (const path of Object.keys(files)) {
    const problem = diskProblem(path) ?? (isHidden(path) && "is hidden");
    if (problem) return yield* damaged(`lists "${path}", which ${problem}`);
  }
  // A hash that is not one matches no file, so its file counts as changed.
  const hashes = new Map(Object.entries(files as Record<string, string>));
  const link: Link = { server, site, slug, version, files: hashes };
  return link;
});

export const needLink = Effect.fn("needLink")(function* (folder: string) {
  return (
    (yield* readLink(folder)) ??
    (yield* usage(
      `${folder} does not belong to a site yet. Make one from it with "agent-sites create ${folder}", or get an existing one with "agent-sites pull <site>".`,
    ))
  );
});

/** Where a path is in the folder. Refuses one that a symbolic link takes somewhere else. */
const locate = Effect.fn("locate")(function* (folder: string, path: string) {
  yield* Effect.fromResult(checkName(path));
  let place = folder;
  for (const part of path.split("/")) {
    place = join(place, part);
    if ((yield* statsOf(place))?.isSymbolicLink())
      return yield* failed(
        `${place} is a symbolic link, which could lead anywhere on this computer. Remove it, or use a new folder.`,
      );
  }
  return place;
});
const statsOf = (place: string) => ifThere(() => lstat(place, { bigint: true }));

interface Ours {
  /** Files that may be replaced. Anything else that is there already belongs to the person. */
  ours: Iterable<string>;
  /** Files to delete. */
  gone?: string[];
}

/**
 * Fails if writing `paths` would touch anything that is not ours. A disk decides for itself which
 * names are the same (on a Mac also "ss" and "ß"), so each path is looked up on the disk, and what
 * is found has to have exactly that name.
 */
export const checkRoom = Effect.fn("checkRoom")(function* (
  folder: string,
  paths: Iterable<string>,
  { ours, gone }: Ours,
) {
  const replaceable = new Set(ours);
  const leaving = new Set(gone);
  const listings = new Map<string, string[]>();
  const list = Effect.fnUntraced(function* (directory: string) {
    const names =
      listings.get(directory) ?? (yield* onDisk(() => readdir(join(folder, directory))));
    listings.set(directory, names);
    return names;
  });
  const at = (path: string) => statsOf(join(folder, path));
  const under = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);

  /** The name by which the folder lists what the disk finds under this name. */
  const listedAs = Effect.fnUntraced(function* (directory: string, name: string) {
    const names = yield* list(directory);
    if (names.includes(name)) return name;
    const found = yield* at(under(directory, name));
    for (const other of names) {
      const stats = yield* at(under(directory, other));
      if (stats?.ino === found?.ino && stats?.dev === found?.dev) return other;
    }
    return name;
  });
  /** Whether `gone` takes it away, for a folder with all that is in it. */
  const leaves = (path: string): Effect.Effect<boolean, CliError> =>
    Effect.gen(function* () {
      if (!(yield* at(path))?.isDirectory()) return leaving.has(path);
      const names = yield* list(path);
      for (const name of names) if (!(yield* leaves(under(path, name)))) return false;
      return names.length > 0;
    });
  const blocker = Effect.fnUntraced(function* (path: string) {
    const parts = path.split("/");
    let directory = "";
    for (const [index, part] of parts.entries()) {
      const stats = yield* at(under(directory, part));
      if (!stats) return null;
      const name = yield* listedAs(directory, part);
      const found = under(directory, name);
      if (yield* leaves(found)) return null;
      const isLast = index === parts.length - 1;
      const fits = isLast ? stats.isFile() && replaceable.has(path) : stats.isDirectory();
      if (name !== part || !fits) return found;
      directory = found;
    }
    return null;
  });

  for (const path of leaving) yield* locate(folder, path);
  const inTheWay = new Set<string>();
  for (const path of paths) {
    yield* locate(folder, path);
    const found = yield* blocker(path);
    if (found) inTheWay.add(found);
  }
  if (inTheWay.size)
    return yield* failure(
      "conflict",
      `These are in the way in ${folder}, and were not put there by this command:\n${[...inTheWay].map((path) => `  ${path}`).join("\n")}\nNothing was written. Move or rename them, or use another folder.`,
      { inTheWay: [...inTheWay] },
    );
});

/**
 * Deletes `gone` and writes `files`, or fails before it changes anything. The files are written to
 * a new folder on the same disk first: if two of their names are one to this disk, one is missing
 * there afterwards.
 */
export const replaceFiles = Effect.fn("replaceFiles")(function* (
  folder: string,
  files: Map<string, Uint8Array | string>,
  owned: Ours,
) {
  yield* checkRoom(folder, files.keys(), owned);
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        onDisk(() => mkdir(folder, { recursive: true })),
        // Only goes if nothing was put in it.
        (made) => (made ? ifThere(() => rmdir(folder)) : Effect.void),
      );
      // Hidden, so it is never part of the site if this is cut off.
      const staging = yield* Effect.acquireRelease(
        onDisk(() => mkdtemp(join(folder, ".agent-sites-"))),
        (made) => ifThere(() => rm(made, { recursive: true, force: true })),
      );
      for (const [path, content] of files) {
        yield* onDisk(() => mkdir(dirname(join(staging, path)), { recursive: true }));
        yield* onDisk(() => writeFile(join(staging, path), content));
      }
      const listed = yield* onDisk(() => readdir(staging, { recursive: true }));
      const stored = new Set(listed.map((path) => path.split(sep).join("/")));
      const lost = [...files.keys()].filter((path) => !stored.has(path));
      if (lost.length)
        return yield* failed(
          `This disk cannot tell these names from others in the site, for example because it ignores upper and lower case:\n${lost.map((path) => `  ${path}`).join("\n")}\nNothing was changed. Rename them in the site first; any connected agent can do that.`,
        );
      for (const path of owned.gone ?? []) yield* remove(folder, path);
      for (const path of files.keys()) {
        const target = yield* locate(folder, path);
        yield* onDisk(() => mkdir(dirname(target), { recursive: true }));
        yield* onDisk(() => rename(join(staging, path), target));
      }
    }),
  );
});

/** Also removes the folders that this leaves empty: a new version may have a file by that name. */
const remove = Effect.fn("remove")(function* (folder: string, path: string) {
  const place = yield* locate(folder, path);
  yield* onDisk(() => rm(place, { force: true }));
  const parts = path.split("/");
  while (parts.pop() && parts.length) {
    const wasEmpty = yield* onDisk(() => rmdir(join(folder, ...parts))).pipe(
      Effect.match({ onFailure: () => false, onSuccess: () => true }),
    );
    if (!wasEmpty) return;
  }
});
