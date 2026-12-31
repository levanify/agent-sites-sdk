/** Caps on what people without a role on a site may write, whichever way they come in. */
import { Effect } from "effect";
import { attribute } from "../actors.ts";
import type { DataContext } from "../contracts.ts";
import { run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import type { Sql } from "../ports.ts";
import { nowText } from "../time.ts";

/** Writes a minute. */
const WRITES = { person: 60, address: 120, site: 600 };

/** `db` is the site's own database. */
export const limitStrangers = Effect.fnUntraced(function* (db: Sql, ctx: DataContext, add: number) {
  const { siteId, actor, membership, address } = ctx;
  if (membership || actor.kind === "system") return;
  const counts = [{ bucket: attribute(actor, membership).id, max: WRITES.person, add }];
  if (address) counts.push({ bucket: `address:${address}`, max: WRITES.address, add });
  const allowed =
    (yield* withinLimits(db, siteId, counts)) &&
    // Counted only now, so that what one person is refused does not use up everyone's share.
    (yield* withinLimits(db, siteId, [{ bucket: "site", max: WRITES.site, add }]));
  if (!allowed)
    return yield* refuse(
      "too_many",
      `Too many changes at once by people the site is not shared with: at most ${WRITES.person} a minute each. Nothing was stored. Try again in a minute.`,
      { retryAfterSeconds: 60 },
    );
});

/** Counts in the site's own database, so the caps hold across servers and Workers. */
export const withinLimits = Effect.fnUntraced(function* (
  db: Sql,
  siteId: string,
  counts: { bucket: string; max: number; add: number }[],
) {
  const minute = (yield* nowText).slice(0, 16);
  const [, ...results] = yield* run(db, [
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
});
