/** Who may open and change a site, and which outside hosts it may reach. People only. */
import type { Principal } from "@agent-access/client";
import { Effect } from "effect";
import { attribute, requirePerson, requireScope } from "../actors.ts";
import type { Actor, Role, SitesService } from "../contracts.ts";
import { guard, guarded, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import { Control, consoleUrl, Settings, type Statement } from "../ports.ts";
import { nowText } from "../time.ts";
import { People } from "../who.ts";
import { SiteAccess } from "./access.ts";
import { logged } from "./activity.ts";
import { Versions } from "./versions.ts";

export const makeShares = Effect.gen(function* () {
  const control = yield* Control;
  const people = yield* People;
  const config = yield* Settings;
  const access = yield* SiteAccess;
  const versions = yield* Versions;

  const change = Effect.fnUntraced(function* (
    actor: Actor,
    siteId: string,
    principal: Principal,
    role: Role | null,
    statement: (siteId: string, at: string) => Statement,
  ) {
    yield* Effect.fromResult(
      requirePerson(actor, "change who a site is shared with", consoleUrl(config, siteId)),
    );
    const site = yield* access.open(actor, siteId, "owner");
    const name = yield* people.nameOf(principal);
    const at = yield* nowText;
    yield* guarded(
      control,
      [
        statement(site.id, at),
        // After the change: of two owners who remove each other at the same moment, one stays.
        guard(sql`EXISTS (SELECT 1 FROM shares WHERE site_id = ${site.id} AND role = 'owner')`),
        logged(site.id, at, attribute(actor, site.role), "sharing.changed", {
          principal,
          name: name ?? "somebody",
          role,
        }),
      ],
      () =>
        Effect.fail(refuse("conflict", "Somebody has to own it. Make another person owner first.")),
    );
  });

  const shares: Pick<SitesService, "share" | "unshare" | "setHostApproval"> = {
    share: Effect.fn("Sites.share")(function* (actor, siteId, { principal, role }) {
      if (role === "commenter")
        return yield* refuse("invalid", "Choose one of: viewer, editor, owner.");
      if (principal === "everyone") {
        if (role !== "viewer")
          return yield* refuse("invalid", "Everyone on the internet can only be viewer.");
        yield* Effect.fromResult(requireScope(actor, "read"));
        const { organization } = yield* access.open(actor, siteId);
        if (!organization || !(yield* people.rules(organization)).sharePublicly)
          return yield* refuse(
            "forbidden",
            "Your organization does not allow opening things to the internet. Ask an admin.",
          );
      }
      yield* change(
        actor,
        siteId,
        principal,
        role,
        (id, at) => sql`INSERT INTO shares (site_id, principal, role, added_at)
          VALUES (${id}, ${principal}, ${role}, ${at})
          ON CONFLICT (site_id, principal) DO UPDATE SET role = excluded.role`,
      );
    }),

    unshare: Effect.fn("Sites.unshare")(function* (actor, siteId, principal) {
      yield* change(
        actor,
        siteId,
        principal,
        null,
        (id) => sql`DELETE FROM shares WHERE site_id = ${id} AND principal = ${principal}`,
      );
    }),

    setHostApproval: Effect.fn("Sites.setHostApproval")(function* (actor, siteId, host, approved) {
      const what = "approve an outside host";
      const person = yield* Effect.fromResult(
        requirePerson(actor, what, consoleUrl(config, siteId)),
      );
      const site = yield* access.open(person, siteId, "owner");
      if (approved) {
        const found = yield* Effect.forEach(
          [site.draftVersion, site.liveVersion].flatMap((number) => number || []),
          (number) => versions.version(site.id, number),
          { concurrency: "unbounded" },
        );
        // Approved hosts end up in a response header, so only names the format accepted get in.
        if (!found.some(({ manifest }) => manifest.hosts.includes(host)))
          return yield* refuse("invalid", `"${host}" is not in the "hosts" list of site.json.`);
      }
      const at = yield* nowText;
      yield* run(control, [
        approved
          ? sql`INSERT INTO approved_hosts (site_id, host, approved_by, approved_at)
              VALUES (${site.id}, ${host}, ${person.userId}, ${at}) ON CONFLICT (site_id, host) DO NOTHING`
          : sql`DELETE FROM approved_hosts WHERE site_id = ${site.id} AND host = ${host}`,
        logged(
          site.id,
          at,
          attribute(person, site.role),
          approved ? "host.approved" : "host.withdrawn",
          { host },
        ),
      ]);
    }),
  };
  return shares;
});
