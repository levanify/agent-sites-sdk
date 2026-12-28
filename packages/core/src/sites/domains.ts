/**
 * Domains of their own that people connect to a site. A domain is served only after its DNS shows a value
 * made for this one site: that it points at this server would also be true of a domain that somebody
 * else is just setting up here.
 */
import { attribute, requirePerson } from "../actors.ts";
import type { Domain, SitesService } from "../contracts.ts";
import { all, first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Config } from "../ports.ts";
import { hostProblem } from "../sources/fetch.ts";
import { consoleUrl, open } from "./access.ts";
import { logged } from "./activity.ts";

const MOST = 10;

interface DomainRow {
  site_id: string;
  host: string;
  proof: string;
  verified_at: string | null;
}

const fromRow = ({ host, proof, verified_at }: DomainRow): Domain => ({
  host,
  record: { name: `_agent-sites.${host}`, value: proof },
  verifiedAt: verified_at,
});

/** People paste whole addresses. Names in other scripts become the form that DNS uses. */
function hostFrom(text: string, config: Config): string {
  const address = `https://${text.trim().replace(/^https?:\/\//i, "")}`;
  const host = URL.canParse(address) ? new URL(address).hostname : text;
  const problem = hostProblem(host, config);
  if (problem)
    throw new SiteError("invalid", `${problem}. Enter a domain you own, such as www.example.com.`);
  // Pages there could set cookies for the console.
  if (new URL(config.appOrigin).hostname.endsWith(`.${host}`))
    throw new SiteError(
      "invalid",
      `This server's own address is under ${host}, so no site can have it. Use another domain.`,
    );
  return host;
}

export function createDomains(
  context: Context,
): Pick<SitesService, "domains" | "addDomain" | "checkDomain" | "removeDomain"> {
  const { ports, config } = context;
  const { control } = ports;

  const read = (siteId: string) =>
    all<DomainRow>(
      control,
      sql`SELECT * FROM domains WHERE site_id = ${siteId} ORDER BY added_at, host`,
    );

  async function owned(actor: Parameters<SitesService["addDomain"]>[0], siteId: string) {
    requirePerson(actor, "connect a domain", consoleUrl(config, siteId));
    const site = await open(context, actor, siteId, "owner");
    return { site, by: attribute(actor, site.role), at: ports.now().toISOString() };
  }

  return {
    async domains(actor, siteId) {
      const site = await open(context, actor, siteId, "editor");
      return (await read(site.id)).map(fromRow);
    },

    async addDomain(actor, siteId, text) {
      const { site, at } = await owned(actor, siteId);
      const host = hostFrom(text, config);
      const others = (await read(site.id)).filter((row) => row.host !== host);
      if (others.length >= MOST)
        throw new SiteError("limit", `A site has at most ${MOST} domains. Remove one first.`);
      await control.batch([
        sql`INSERT INTO domains (site_id, host, proof, added_at)
          VALUES (${site.id}, ${host}, ${newId("site-proof")}, ${at})
          ON CONFLICT (site_id, host) DO NOTHING`,
      ]);
    },

    async checkDomain(actor, siteId, host) {
      const { site, by, at } = await owned(actor, siteId);
      const row = await first<DomainRow>(
        control,
        sql`SELECT * FROM domains WHERE site_id = ${site.id} AND host = ${host}`,
      );
      if (!row)
        throw new SiteError("not_found", `${host} is not in this site's list. Add it first.`);
      if (row.verified_at) return;
      const { name, value } = fromRow(row).record;
      if (!(await ports.txtRecords(name)).includes(value))
        throw new SiteError(
          "invalid",
          `There is no TXT record ${name} with the value ${value} yet. A new record can take an hour to show up. Try again then.`,
        );
      // Whoever controls the DNS now decides, also over a site that had the domain before.
      const before = await first<DomainRow>(
        control,
        sql`SELECT * FROM domains WHERE host = ${host} AND verified_at IS NOT NULL`,
      );
      await control.batch([
        sql`DELETE FROM domains WHERE host = ${host} AND verified_at IS NOT NULL`,
        ...(before ? [logged(before.site_id, at, by, "domain.removed", { host })] : []),
        sql`UPDATE domains SET verified_at = ${at} WHERE site_id = ${site.id} AND host = ${host}`,
        logged(site.id, at, by, "domain.connected", { host }),
      ]);
    },

    async removeDomain(actor, siteId, host) {
      const { site, by, at } = await owned(actor, siteId);
      const row = (await read(site.id)).find((row) => row.host === host);
      if (!row) return;
      await control.batch([
        sql`DELETE FROM domains WHERE site_id = ${site.id} AND host = ${host}`,
        ...(row.verified_at ? [logged(site.id, at, by, "domain.removed", { host })] : []),
      ]);
    },
  };
}
