import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { LIMITS } from "@agent-sites/format";
import { packTar, type TarEntry } from "modern-tar";
import { describe, expect, test } from "vitest";
import { ann, manifest } from "./sites-support.ts";
import { entry, tgz, withUpload } from "./transfer-support.ts";

describe("reading archives", () => {
  test("a real tar of a folder, with a top folder, ./ or neither, minus the junk", async () => {
    const { upload } = await withUpload();
    const root = mkdtempSync(join(tmpdir(), "agent-sites-"));
    try {
      const long = `${"đ".repeat(60)}/${"f".repeat(120)}.txt`;
      const files = {
        "site.json": manifest(),
        "index.html": "<p>hi</p>",
        [long]: "long",
        "empty.txt": "",
        ".DS_Store": "junk",
        "._index.html": "junk",
        "node_modules/a/index.js": "junk",
        ".git/config": "junk",
      };
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(root, "trip", path, ".."), { recursive: true });
        writeFileSync(join(root, "trip", path), content);
      }
      symlinkSync("../a/index.js", join(root, "trip/node_modules/link"));
      const expected = ["empty.txt", "index.html", "site.json", long].sort();
      for (const args of [
        ["-C", root, "trip"],
        ["-C", join(root, "trip"), "."],
        ["-C", root, "./trip"],
      ]) {
        const version = await upload(execFileSync("tar", ["czf", "-", ...args]));
        // Disks may store accents either way.
        expect(
          Object.keys(version.files)
            .map((path) => path.normalize("NFC"))
            .sort(),
        ).toEqual(expected);
      }
      symlinkSync("/etc/passwd", join(root, "trip/passwd"));
      await expect(
        upload(execFileSync("tar", ["czf", "-", "-C", root, "trip"])),
      ).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("symlink") });
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  test("zeros after the end, which macOS tar writes to a pipe, are fine; anything else is not", async () => {
    const { upload } = await withUpload();
    const good = await tgz(entry("site.json", manifest()), entry("a", "y".repeat(100_000)));
    const padded = new Uint8Array(good.length + 5_000);
    padded.set(good);
    expect(Object.keys((await upload(padded)).files)).toEqual(["site.json", "a"]);
    padded[good.length + 10] = 1;
    await expect(upload(padded)).rejects.toMatchObject({ code: "invalid" });
  });

  test("merging one folder of assets keeps its name", async () => {
    const { upload } = await withUpload("merge");
    const { files } = await upload(await tgz(entry("assets/a.css"), entry("assets/b.css")));
    expect(Object.keys(files)).toContain("assets/a.css");
  });

  test("refuses links, devices and paths that climb out", async () => {
    const { sites, upload, site } = await withUpload();
    const base = entry("site.json", manifest());
    const special = (type: "link" | "symlink" | "character-device" | "fifo"): TarEntry => ({
      header: { name: "x", size: 0, type, linkname: "site.json" },
    });
    for (const bad of [
      special("link"),
      special("symlink"),
      special("character-device"),
      special("fifo"),
      entry("../x"),
      entry("a/../../x"),
      entry("/etc/x"),
      entry("a\\..\\x"),
    ])
      await expect(upload(await tgz(base, bad))).rejects.toMatchObject({ code: "invalid" });
    await expect(upload(await tgz(entry("../site.json", manifest())))).rejects.toMatchObject({
      code: "invalid",
    });
    expect((await sites.get(ann, site.id)).draftVersion).toBe(1);
  });

  test("refuses a path that is there twice, in a folder and in an export", async () => {
    const { ports, sites, transfer, site, upload } = await withUpload();
    const stored: number[] = [];
    const put = ports.blobs.put;
    ports.blobs.put = async (key, bytes) => {
      stored.push(bytes.length);
      await put(key, bytes);
    };
    const twice = [entry("a.bin", "x".repeat(LIMITS.fileBytes)), entry("./a.bin", "small")];
    const refused = { code: "invalid", message: expect.stringMatching(/a\.bin" .*twice/) };
    await expect(upload(await tgz(entry("site.json", manifest()), ...twice))).rejects.toMatchObject(
      refused,
    );
    const info = { format: 1, name: "Trip", slug: "trip", version: 1 };
    const exported = await tgz(
      entry("archive.json", JSON.stringify(info)),
      entry("files/site.json", manifest()),
      entry("files/a.bin", "large"),
      entry("files/a.bin", "x"),
    );
    await expect(transfer.importSite(ann, exported, {})).rejects.toMatchObject(refused);
    expect(stored).toEqual([]);
    expect((await sites.get(ann, site.id)).draftVersion).toBe(1);
  });

  test("never reads an entry larger than a file may be, nor keeps very long paths", async () => {
    const { transfer, upload } = await withUpload();
    const large = "x".repeat(LIMITS.fileBytes + 1);
    const tooLarge = { code: "limit", message: expect.stringContaining(`${LIMITS.fileBytes}`) };
    const site = [entry("site.json", manifest()), entry("a.bin", large)];
    await expect(upload(await tgz(...site))).rejects.toMatchObject(tooLarge);
    const info = JSON.stringify({ format: 1, name: "Trip", slug: "trip", version: 1 });
    const exported = await tgz(
      entry("archive.json", info),
      entry("files/site.json", manifest({ collections: { c: {} } })),
      entry("data/c.jsonl", large),
    );
    await expect(transfer.importSite(ann, exported, {})).rejects.toMatchObject(tooLarge);
    await expect(upload(await tgz(entry("a".repeat(100_000))))).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/^The archive has a path of 100000 characters/),
    });
  });

  test("refuses broken archives, too many files and decompression bombs", async () => {
    const { upload } = await withUpload();
    const good = await tgz(entry("site.json", manifest()), entry("a", "y".repeat(5_000)));
    for (const bad of [
      new TextEncoder().encode("PK not a tar"),
      good.slice(0, good.length - 40),
      new Uint8Array(gzipSync(gunzipSync(good).subarray(0, 2_000))),
    ])
      await expect(upload(bad)).rejects.toMatchObject({
        code: "invalid",
        message: expect.stringContaining("tar czf"),
      });
    const many = await tgz(...Array.from({ length: 2_100 }, (_, i) => entry(`f${i}`, "")));
    await expect(upload(many)).rejects.toMatchObject({ code: "limit" });
    const large = "0".repeat(LIMITS.siteBytes / 5);
    const six = await tgz(...Array.from({ length: 6 }, (_, i) => entry(`f${i}`, large)));
    await expect(upload(six)).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/^The site's files would be/),
    });
    await expect(upload(new Uint8Array(LIMITS.archiveBytes + 1))).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/bytes compressed/),
    });

    // Far more than fits in the limit once unpacked, in junk that would be skipped.
    const chunk = Buffer.alloc(LIMITS.siteBytes / 2);
    const header = (
      await packTar([{ header: { name: "node_modules/x", size: 0, type: "file" } }])
    ).slice(0, 512);
    header.set(new TextEncoder().encode("77777777777"), 124);
    header.fill(32, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.set(new TextEncoder().encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    const bomb = gzipSync(Buffer.concat([header, chunk, chunk, chunk, chunk, chunk]));
    expect(bomb.length).toBeLessThan(2_000_000);
    await expect(upload(new Uint8Array(bomb))).rejects.toMatchObject({
      code: "limit",
      message: expect.stringContaining("most of it node_modules or .git"),
    });
  }, 60_000);
});
