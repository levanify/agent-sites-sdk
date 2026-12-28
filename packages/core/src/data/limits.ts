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

/** Reading, for one network a minute, or for one person's agents. */
const READS = { ms: 20_000, atOnce: 8 };
/** What a read counts for at least: a database that answers at once still has work with it. */
const LEAST_MS = 5;

/**
 * Limits how much of the database people without a role may use for reading. Counts time and not
 * requests, because a whole office may watch a small site from one address, while a few queries on a
 * huge one keep a database busy. Each server counts for itself: counting together would cost about as
 * much as most reads do.
 */
export class ReadBudget {
  readonly #now: () => Date;
  #minute = "";
  #spent = new Map<string, number>();
  readonly #lines = new Map<string, { running: number; waiting: (() => void)[] }>();

  constructor(now: () => Date) {
    this.#now = now;
  }

  async run<T>(ctx: DataContext, read: () => Promise<T>): Promise<T> {
    if (ctx.membership || ctx.actor.kind === "system") return read();
    const who = `${ctx.siteId} ${ctx.address ?? attribute(ctx.actor, null).id}`;
    await this.#enter(who);
    try {
      this.#check(who);
      const started = this.#now().getTime();
      try {
        return await read();
      } finally {
        const took = Math.max(LEAST_MS, this.#now().getTime() - started);
        this.#spent.set(who, (this.#spent.get(who) ?? 0) + took);
      }
    } finally {
      this.#leave(who);
    }
  }

  #check(who: string): void {
    const now = this.#now();
    const minute = now.toISOString().slice(0, 16);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#spent.clear();
    }
    if ((this.#spent.get(who) ?? 0) >= READS.ms)
      throw new SiteError(
        "too_many",
        "Your network has read a lot from this site in the last minute. Try again in a minute.",
        { retryAfterSeconds: 60 - now.getUTCSeconds() },
      );
  }

  /** The rest wait, so that many reads at once are counted before the last ones start. */
  async #enter(who: string): Promise<void> {
    const line = this.#lines.get(who) ?? { running: 0, waiting: [] };
    this.#lines.set(who, line);
    if (line.running >= READS.atOnce)
      return new Promise((resolve) => void line.waiting.push(resolve));
    line.running++;
  }

  #leave(who: string): void {
    const line = this.#lines.get(who);
    const next = line?.waiting.shift();
    if (next) next();
    else if (line && --line.running === 0) this.#lines.delete(who);
  }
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
