/** What the page of one site shows, and what is still missing there. */
import { type Manifest, secretsUsed } from "@agent-sites/format";
import { atLeast } from "../../actors.ts";
import type {
  ActivityEntry,
  CollectionStats,
  SecretSummary,
  SiteWithRole,
  SourceStatus,
  VersionSummary,
} from "../../contracts.ts";
import type { Visit } from "./shared.tsx";

/** Everything the page shows, loaded for this person's role. Empty where the role may not look. */
export interface Loaded {
  site: SiteWithRole;
  /** Rules visitors live under now, and those of the newest version. Null before either exists. */
  live: Manifest | null;
  /** Null for everyone but editors, as the draft itself is. */
  draft: Manifest | null;
  history: VersionSummary[];
  approved: string[];
  stats: CollectionStats[];
  sources: SourceStatus[];
  /** Null for editors, who may not list them. */
  secrets: SecretSummary[] | null;
  activity: ActivityEntry[];
}

export async function load({ services, user }: Visit, id: string): Promise<Loaded> {
  const { sites, data, sources } = services;
  const site = await sites.get(user, id);
  const editor = atLeast(site.role, "editor");
  const manifest = async (number: number | null) =>
    number ? (await sites.readVersion(site, number)).manifest : null;
  const [live, draft] = await Promise.all([
    manifest(site.liveVersion),
    editor ? manifest(site.draftVersion) : null,
  ]);
  const base = { site, live, draft };
  if (!editor)
    return {
      ...base,
      history: [],
      approved: [],
      stats: [],
      sources: [],
      secrets: null,
      activity: [],
    };
  const [history, approved, stats, status, secrets, activity] = await Promise.all([
    sites.history(user, site.id),
    sites.unchecked.approvedHosts(site.id),
    draft
      ? data.stats({
          siteId: site.id,
          manifest: draft,
          actor: user,
          membership: site.role,
        })
      : Promise.resolve([]),
    sources.status(user, site.id),
    site.role === "owner" ? sources.listSecrets(user, site.id) : null,
    sites.activity(user, site.id),
  ]);
  return { ...base, history, approved, stats, sources: status, secrets, activity };
}

export interface Props {
  page: Loaded;
  visit: Visit;
}

/** Replaced in place when the share dialog changes it. */
export const declaredHosts = ({ live, draft }: Loaded) => [
  ...new Set([...(live?.hosts ?? []), ...(draft?.hosts ?? [])]),
];

/** Secrets the sources refer to, with the one host each is for. */
export function neededSecrets({ live, draft }: Loaded): { name: string; host: string }[] {
  const needed = new Map<string, string>();
  for (const manifest of [draft, live])
    for (const source of Object.values(manifest?.sources ?? {}))
      for (const name of secretsUsed(source)) needed.set(name, new URL(source.url).hostname);
  return [...needed].map(([name, host]) => ({ name, host }));
}

export const missingSecrets = (page: Loaded) =>
  page.secrets
    ? neededSecrets(page).filter(({ name }) => !page.secrets?.some((s) => s.name === name))
    : [];
