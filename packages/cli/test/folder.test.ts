import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { packTar } from "modern-tar";
import { expect, test } from "vitest";
import { unpack } from "../src/archive.ts";
import { diskProblem, removeFiles, writeFiles } from "../src/folder.ts";

test("paths that mean something else to Windows are refused there", () => {
  const everywhere = ["..", "a/../b", "/a", "a\\b", "C:/a", "c:a", "a//b", ""];
  for (const path of everywhere)
    expect([path, diskProblem(path, "darwin")]).not.toEqual([path, null]);
  const windows = [
    "a.txt:stream",
    "GIT~1/config",
    "dir./a",
    "a/.. /b",
    "nul",
    "js/COM1.js",
    "a?.html",
  ];
  for (const path of windows) {
    expect([path, diskProblem(path, "win32")]).not.toEqual([path, null]);
    expect([path, diskProblem(path, "darwin")]).toEqual([path, null]);
  }
  for (const path of ["index.html", "js/app.v2.js", ".well-known/x", "a b/ü.png", "console.js"])
    expect([path, diskProblem(path, "win32")]).toEqual([path, null]);
});

test("a file can take the place of a folder that a new version no longer has", async () => {
  const folder = await mkdtemp(join(tmpdir(), "agent-sites-folder-"));
  try {
    await mkdir(join(folder, "kept"));
    await writeFile(join(folder, "kept/mine.txt"), "mine");
    await writeFiles(
      folder,
      new Map([
        ["a/b/c.txt", "old"],
        ["kept/theirs.txt", "old"],
      ]),
    );
    await removeFiles(folder, ["a/b/c.txt", "kept/theirs.txt"]);
    await writeFiles(folder, new Map([["a", "new"]]));
    expect((await readdir(folder)).sort()).toEqual(["a", "kept"]);
    expect(await readdir(join(folder, "kept"))).toEqual(["mine.txt"]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("an archive with a link in it is refused, not quietly thinned out", async () => {
  const link = { name: "keys", size: 0, type: "symlink" as const, linkname: "../../.ssh" };
  const page = { header: { name: "index.html", size: 1, type: "file" as const }, body: "x" };
  await expect(unpack(gzipSync(await packTar([page, { header: link }])))).rejects.toThrow(
    "symlink",
  );
  const skipped = { ...link, name: "node_modules/.bin/x" };
  const { files } = await unpack(gzipSync(await packTar([page, { header: skipped }])));
  expect([...files.keys()]).toEqual(["index.html"]);
});
