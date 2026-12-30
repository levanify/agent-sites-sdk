/** Archives made by hand, and a site to send them to. */
import { gunzipSync, gzipSync } from "node:zlib";
import { packTar, type TarEntry, unpackTar } from "modern-tar";
import { expect } from "vitest";
import { agentOf, ann, setup } from "./sites-support.ts";

export const tokenOf = ({ url }: { url: string }) => {
  expect(url).toMatch(/^http:\/\/localhost:8787\/transfer\//);
  return url.split("/").at(-1) as string;
};
export const entry = (name: string, body = "x"): TarEntry => ({
  header: { name, size: new TextEncoder().encode(body).length, type: "file" },
  body,
});
export const tgz = async (...entries: TarEntry[]) =>
  new Uint8Array(gzipSync(await packTar(entries)));

/** Every entry by path, and the order they came in. */
export async function unpack(response: Response) {
  const entries = await unpackTar(gunzipSync(await response.arrayBuffer()), { strict: true });
  return new Map(entries.map(({ header, data }) => [header.name, new TextDecoder().decode(data)]));
}

export const document = (id: string, data: object) => ({
  id,
  data: data as Record<string, unknown>,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-02-01T00:00:00.000Z",
  origin: "visitor" as const,
});

export async function withUpload(mode: "merge" | "replace" = "replace") {
  const world = await setup();
  const site = await world.newSite();
  const upload = async (body: Uint8Array) => {
    const { draftVersion } = await world.sites.get(ann, site.id);
    const input = { baseVersion: draftVersion, mode, message: "up" };
    const link = await world.transfer.createUpload(agentOf(ann), site.id, input);
    return world.transfer.receiveUpload(tokenOf(link), async () => body);
  };
  return { ...world, site, upload };
}
