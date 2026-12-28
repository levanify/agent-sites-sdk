/** Telling those who wait that the documents of a site have changed. One per process or Durable Object. */
import { chunks, inList } from "../db/sql.ts";
import type { Sql, Statement } from "../ports.ts";

/** How long a change made by another server may go unnoticed. */
const LOOK_MS = 1_000;

/** Every change to documents raises the revision of their collection in the same batch. */
export const raisesRevision = (statements: Statement[]) =>
  statements.some(({ sql }) => sql.startsWith("INSERT INTO collections"));

export class Changes {
  readonly #waiting = new Map<string, Set<(changed: boolean) => void>>();
  readonly #elsewhere: Sql | undefined;
  #looking = false;
  #closed = false;

  /** `elsewhere` is a database that other servers write to as well. */
  constructor(elsewhere?: Sql) {
    this.#elsewhere = elsewhere;
  }

  /** The database of one site, telling us about every change. */
  announcing(db: Sql, siteId: string): Sql {
    return {
      dialect: db.dialect,
      batch: async (statements) => {
        const results = await db.batch(statements);
        if (raisesRevision(statements)) this.tell(siteId);
        return results;
      },
    };
  }

  tell(siteId: string): void {
    this.#wake(siteId, true);
  }

  /** `Ports.nextChange`. */
  next(siteId: string, ms: number): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiting = this.#waiting.get(siteId) ?? new Set();
      this.#waiting.set(siteId, waiting);
      const done = (changed: boolean) => {
        clearTimeout(timer);
        waiting.delete(done);
        if (!waiting.size && this.#waiting.get(siteId) === waiting) this.#waiting.delete(siteId);
        resolve(changed);
      };
      const timer = setTimeout(done, ms, false);
      waiting.add(done);
      if (this.#elsewhere && !this.#looking) void this.#look(this.#elsewhere);
    });
  }

  /** Answers everybody, so that a server can stop. */
  close(): void {
    this.#closed = true;
    for (const siteId of [...this.#waiting.keys()]) this.#wake(siteId, false);
  }

  #wake(siteId: string, changed: boolean) {
    for (const done of [...(this.#waiting.get(siteId) ?? [])]) done(changed);
  }

  /** One query a second for all who wait, and none while nobody does. */
  async #look(db: Sql) {
    this.#looking = true;
    const seen = new Map<string, number>();
    while (this.#waiting.size) {
      const sites = [...this.#waiting.keys()];
      const results = await Promise.all(
        chunks(sites, 90).map((some) =>
          db.batch([
            {
              sql: `SELECT site_id, SUM(revision) AS revisions FROM collections
                WHERE site_id ${inList(some)} GROUP BY site_id`,
              params: some,
            },
          ]),
        ),
      ).catch((error) => {
        // Those who wait ask again by themselves, and then hear what is wrong.
        console.error("Could not look for changes:", error);
        return [];
      });
      for (const { rows } of results.flat())
        for (const { site_id, revisions } of rows as { site_id: string; revisions: number }[]) {
          // Also the first time: it may have changed since whoever waits looked.
          if (seen.get(site_id) !== revisions) this.tell(site_id);
          seen.set(site_id, revisions);
        }
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
    this.#looking = false;
  }
}
