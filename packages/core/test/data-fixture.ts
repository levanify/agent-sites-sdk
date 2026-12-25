import type { Identity } from "@agent-access/client";
import { type Manifest, parseManifest } from "@agent-sites/format";
import { asAgent, asUser } from "../src/actors.ts";
import type { Actor, DataContext, DataService, Role, Scope } from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import type { Context } from "../src/platform.ts";
import type { Sql, Statement } from "../src/ports.ts";
import { type TestPorts, testConfig, testPorts } from "./support.ts";

const identity = (id: string): Identity => ({
  person: { id, name: id, email: `${id}@example.com`, confirmed: true },
  organizations: [],
  principals: [`person:${id}`],
  signedOutAt: null,
});
export const user = (id: string): Actor => asUser(identity(id));
export const visitor = (id: string): Actor => ({ kind: "visitor", visitorId: id });
export const agent = (id: string, scopes: Scope[]): Actor =>
  asAgent({ ...identity(id), agent: { id: "c", name: "Codex" }, scopes, organization: null });

export function manifest(collections: Record<string, unknown>): Manifest {
  const result = parseManifest(JSON.stringify({ format: 1, name: "Test", collections }));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.manifest;
}

export interface DataFixture {
  data: DataService;
  ports: TestPorts;
  sql: Sql;
  /** Every statement sent so far. */
  statements: Statement[];
  siteId: string;
  as(actor: Actor, role?: Role | null): DataContext;
  owner: DataContext;
  editor: DataContext;
}

/** `before` runs ahead of every batch, to let something else happen between a read and a write. */
export async function dataFixture(
  collections: Record<string, unknown>,
  before: (statements: Statement[]) => Promise<void> | void = () => {},
): Promise<DataFixture> {
  const ports = await testPorts();
  const inner = ports.siteData("");
  const statements: Statement[] = [];
  const sql: Sql = {
    dialect: inner.dialect,
    async batch(batch) {
      statements.push(...batch);
      await before(batch);
      return inner.batch(batch);
    },
  };
  ports.siteData = () => sql;
  const data = createData({ ports, config: testConfig, services: {} } as unknown as Context);
  const siteId = "site_1";
  const as = (actor: Actor, membership: Role | null = null): DataContext => ({
    siteId,
    manifest: manifest(collections),
    actor,
    membership,
  });
  const owner = as(user("olive"), "owner");
  const editor = as(user("ed"), "editor");
  return { data, ports, sql, statements, siteId, as, owner, editor };
}
