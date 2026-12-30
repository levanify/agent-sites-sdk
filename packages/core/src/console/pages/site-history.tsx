import type { ActivityEntry, SiteWithRole, VersionSummary } from "../../contracts.ts";
import { Act, capital, count, publishing, Section, When, who } from "./shared.tsx";
import type { Props } from "./site-loaded.ts";

const FIRST_VERSIONS = 6;

export function Versions({ page: { site, history }, visit }: Props) {
  const track = (versions: VersionSummary[]) => (
    <ol class="track">
      {versions.map((version) => (
        <li class={trackClass(version, site)}>
          <div class="stack tight">
            <h3>{version.message || "No description"}</h3>
            <small>
              Version {version.number} by {who(version.by, visit.user)},{" "}
              <When at={version.createdAt} now={visit.now} />, {count(version.fileCount, "file")}
            </small>
            {version.live && <p class="live">Live: this is what visitors see</p>}
            {!version.live && version.number === site.draftVersion && (
              <p>
                <a href={site.draftUrl}>Newest draft</a>
              </p>
            )}
          </div>
          {!version.live && (
            <Act
              action="publish"
              values={publishing(site, version.number)}
              label={`Make version ${version.number} live`}
              confirm={
                site.liveVersion === null
                  ? `Publish version ${version.number}?`
                  : `Visitors will see version ${version.number} instead of version ${site.liveVersion}. The site's data stays as it is.`
              }
            >
              Make live
            </Act>
          )}
        </li>
      ))}
    </ol>
  );
  return (
    <Section id="versions" title="Versions">
      {history.length === 0 && <p>None yet. Every change an agent makes shows up here.</p>}
      {history.length > 0 && (
        <p class="prose quiet">
          Any version can be made live again. That changes the pages, not the data.
        </p>
      )}
      {track(history.slice(0, FIRST_VERSIONS))}
      {history.length > FIRST_VERSIONS && (
        <details>
          <summary>{count(history.length - FIRST_VERSIONS, "older version")}</summary>
          <div class="inside">{track(history.slice(FIRST_VERSIONS))}</div>
        </details>
      )}
    </Section>
  );
}

const trackClass = (version: VersionSummary, site: SiteWithRole) =>
  version.live ? "current" : version.number > (site.liveVersion ?? 0) ? "ahead" : undefined;

const FIRST_ENTRIES = 8;

export function Activity({ page: { activity }, visit }: Props) {
  const list = (entries: ActivityEntry[]) => (
    <ul class="log">
      {entries.map((entry) => (
        <li>
          <span>
            <strong>{capital(who(entry.by, visit.user))}</strong> {describe(entry)}
          </span>
          <small>
            <When at={entry.at} now={visit.now} />
          </small>
        </li>
      ))}
    </ul>
  );
  return (
    <Section id="activity" title="Activity">
      {list(activity.slice(0, FIRST_ENTRIES))}
      {activity.length > FIRST_ENTRIES && (
        <details>
          <summary>
            {count(activity.length - FIRST_ENTRIES, "earlier entry", "earlier entries")}
          </summary>
          <div class="inside">{list(activity.slice(FIRST_ENTRIES))}</div>
        </details>
      )}
    </Section>
  );
}

/** A new action does not compile until it has a sentence here. */
function describe({ action, detail }: ActivityEntry): string {
  switch (action) {
    case "site.created":
      return "created the site";
    case "site.imported":
      return detail.from ? `imported it from an export of ${detail.from}` : "imported its files";
    case "site.renamed":
      return [
        detail.name !== undefined && `named it ${detail.name}`,
        detail.slug !== undefined && `gave it the address ${detail.slug}`,
      ]
        .filter(Boolean)
        .join(" and ");
    case "site.trashed":
      return "moved it to trash";
    case "site.restored":
      return "restored it from trash";
    case "version.committed":
      return `made version ${detail.version}`;
    case "version.approved":
      return `approved version ${detail.version} for Agent Kit`;
    case "version.published":
      return `made version ${detail.version} live`;
    case "sharing.changed":
      if (detail.principal === "everyone")
        return detail.role ? "opened it to everyone on the internet" : "closed it to the internet";
      return detail.role
        ? `gave ${detail.name} the role ${detail.role}`
        : `took access away from ${detail.name}`;
    case "host.approved":
      return `allowed ${detail.host}`;
    case "host.withdrawn":
      return `stopped allowing ${detail.host}`;
    case "source.refreshed":
      return `refreshed ${detail.source}${detail.state === "ok" ? "" : ", which did not work"}`;
    case "secret.saved":
      return `entered the secret ${detail.name} for ${detail.host}`;
    case "secret.deleted":
      return `deleted the secret ${detail.name}`;
  }
}
