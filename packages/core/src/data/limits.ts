/** Caps on what people without a role on a site may write, whichever way they come in. */
import { attribute } from "../actors.ts";
import type { DataContext } from "../contracts.ts";
import { sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Ports } from "../ports.ts";

/** Writes a minute. */
const WRITES = { person: 60, address: 120, site: 600 };

export async function limitStrangers(ports: Ports, ctx: DataContext, add: number): Promise<void> {
  const { siteId, actor, membership, address } = ctx;
  if (membership || actor.kind === "system") return;
  const counts = [{ bucket: attribute(actor, membership).id, max: WRITES.person, add }];
  if (address) counts.push({ bucket: `address:${address}`, max: WRITES.address, add });
  const allowed =
    (await withinLimits(ports, siteId, counts)) &&
    // Counted only now, so that what one person is refused does not use up everyone's share.
    (await withinLimits(ports, siteId, [{ bucket: "site", max: WRITES.site, add }]));
  if (!allowed)
    throw new SiteError(
      "too_many",
      `Too many changes at once by people who were not added to the site: at most ${WRITES.person} a minute each. Nothing was stored. Try again in a minute.`,
      { retryAfterSeconds: 60 },
    );
}

/** Counts in the site's own database, so the caps hold across servers and Workers. */
export async function withinLimits(
  ports: Ports,
  siteId: string,
  counts: { bucket: string; max: number; add: number }[],
): Promise<boolean> {
  const minute = ports.now().toISOString().slice(0, 16);
  const [, ...results] = await ports.siteData(siteId).batch([
    sql`DELETE FROM write_limits WHERE site_id = ${siteId} AND window_start < ${minute}`,
    ...counts.map(
      ({ bucket, add }) => sql`
        INSERT INTO write_limits (site_id, bucket, window_start, hits)
        VALUES (${siteId}, ${bucket}, ${minute}, ${add})
        ON CONFLICT (site_id, bucket) DO UPDATE SET hits = write_limits.hits + excluded.hits
        RETURNING hits`,
    ),
  ]);
  return counts.every(({ max }, index) => Number(results[index]?.rows[0]?.hits) <= max);
}
