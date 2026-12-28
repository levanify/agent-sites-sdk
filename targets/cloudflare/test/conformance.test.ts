import { fileURLToPath } from "node:url";
import { type Blobs, GuardFailed, migrate, type Sql } from "@agent-sites/core";
import { conformance } from "@agent-sites/core/testing";
import { createTestHarness, unstable_readConfig } from "wrangler";

conformance("Cloudflare: D1, Durable Objects and R2 in workerd", async () => {
  const { compatibility_date, compatibility_flags, durable_objects, migrations } =
    unstable_readConfig({ config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) });
  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "conformance",
          main: fileURLToPath(new URL("./worker.ts", import.meta.url)),
          compatibility_date,
          compatibility_flags,
          durable_objects,
          migrations,
          d1_databases: ["DB", "EMPTY_DB"].map((binding) => ({ binding, database_id: binding })),
          r2_buckets: [{ binding: "BLOBS", bucket_name: "blobs" }],
        },
      },
    ],
  });
  await server.listen();
  const url = (path: string, name = "", ms = 0) =>
    `http://ports/${path}?${new URLSearchParams({ name, ms: String(ms) }).toString()}`;

  const sql = (path: string, name?: string): Sql => ({
    dialect: "sqlite",
    async batch(statements) {
      const response = await server.fetch(url(path, name), {
        method: "POST",
        body: JSON.stringify(statements),
      });
      if (response.ok) return (await response.json()) as Awaited<ReturnType<Sql["batch"]>>;
      throw response.status === 409 ? new GuardFailed() : new Error(await response.text());
    },
  });
  const blobs: Blobs = {
    async put(key, bytes) {
      await server.fetch(url("blob", key), { method: "PUT", body: bytes });
    },
    async get(key) {
      const response = await server.fetch(url("blob", key));
      return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
    },
    async delete(keys) {
      const body = JSON.stringify(keys);
      await server.fetch(url("blob"), { method: "DELETE", body });
    },
  };

  const control = sql("control");
  await migrate(control, "control");
  await migrate(control, "auth");
  return {
    ports: {
      control,
      siteData: (siteId) => sql("site", siteId),
      nextChange: async (siteId, ms) =>
        (await (await server.fetch(url("wait", siteId, ms))).json()) as boolean,
      blobs,
      outbound: async () => new Response("no network in tests", { status: 502 }),
      txtRecords: async () => [],
      now: () => new Date(),
      defer: (work) => void work,
    },
    emptyDatabase: async () => [sql("empty"), sql("empty")],
    close: () => server.close(),
  };
});
