import { describeAccess, type Manifest, secretsUsed } from "@agent-sites/format";
import type { Child } from "hono/jsx";
import { atLeast } from "../../actors.ts";
import type {
  ActivityEntry,
  CollectionStats,
  SecretSummary,
  SiteWithRole,
  SourceStatus,
  VersionSummary,
} from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import { Field, htmlPage } from "../layout.tsx";
import {
  Act,
  capital,
  count,
  done,
  Flash,
  openTo,
  type PageHandler,
  Plate,
  redirect,
  Section,
  text,
  unknownForm,
  type Visit,
  When,
  who,
} from "./shared.tsx";

/** Everything the page shows, loaded for this person's role. Empty where the role may not look. */
interface Loaded {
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

async function load({ services, user }: Visit, id: string): Promise<Loaded> {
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

export const sitePage =
  (id: string): PageHandler =>
  async (visit, form) => {
    if (form) return change(visit, id, form);
    const page = await load(visit, id);
    const { site } = page;
    const editor = atLeast(site.role, "editor");
    const props = { page, visit };
    return htmlPage({
      title: site.name,
      user: visit.viewer,
      tab: "sites",
      shares: canShare(site, visit),
      children: (
        <>
          <Flash url={visit.url} />
          <div class="stack">
            <h1>{site.name}</h1>
            <Plate site={site} big />
            <Opening site={site} visit={visit} />
          </div>
          {editor && <NeedsAttention {...props} />}
          {editor && (
            <nav class="jump" aria-label="On this page">
              <a href="#sharing">Sharing</a>
              <a href="#versions">Versions</a>
              <a href="#data">Data</a>
              <a href="#sources">Sources</a>
              <a href="#hosts">Outside hosts</a>
              <a href="#activity">Activity</a>
              <a href="#manage">Download and settings</a>
            </nav>
          )}
          <Sharing {...props} />
          {editor && (
            <>
              <Versions {...props} />
              <Data {...props} />
              <Sources {...props} />
              <Hosts {...props} />
              <Activity {...props} />
            </>
          )}
          <Manage site={site} />
        </>
      ),
    });
  };

interface Props {
  page: Loaded;
  visit: Visit;
}

/** Replaced in place when the share dialog changes it. */
const Audience = ({ site, visit }: { site: SiteWithRole; visit: Visit }) => (
  <span data-audience>{openTo(site, visit)}</span>
);

function Opening({ site, visit }: { site: SiteWithRole; visit: Visit }) {
  const editor = site.role !== "viewer";
  if (site.liveVersion === null)
    return (
      <div class="row">
        {editor && site.draftVersion > 0 && (
          <a class="button main" href={site.draftUrl}>
            Open draft
          </a>
        )}
        <p>
          {site.draftVersion === 0
            ? "Empty. Ask your agent to add the first version."
            : "Not published yet. Only editors can open the draft."}
        </p>
      </div>
    );
  return (
    <div class="row">
      <a class="button main" href={site.url}>
        Open live site
      </a>
      {editor && site.draftVersion > site.liveVersion && (
        <a class="button" href={site.draftUrl}>
          Open draft
        </a>
      )}
      <p>
        <span class="live">Live.</span> <Audience site={site} visit={visit} />
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

/** Hosts either manifest asks for: approving one before publishing avoids a broken page after. */
const declaredHosts = ({ live, draft }: Loaded) => [
  ...new Set([...(live?.hosts ?? []), ...(draft?.hosts ?? [])]),
];

/** Secrets the sources refer to, with the one host each is for. */
function neededSecrets({ live, draft }: Loaded): { name: string; host: string }[] {
  const needed = new Map<string, string>();
  for (const manifest of [draft, live])
    for (const source of Object.values(manifest?.sources ?? {}))
      for (const name of secretsUsed(source)) needed.set(name, new URL(source.url).hostname);
  return [...needed].map(([name, host]) => ({ name, host }));
}

const missingSecrets = (page: Loaded) =>
  page.secrets
    ? neededSecrets(page).filter(({ name }) => !page.secrets?.some((s) => s.name === name))
    : [];

function NeedsAttention({ page, visit }: Props) {
  const { site, live, draft, approved, sources } = page;
  const owner = site.role === "owner";
  const items: Child[] = [];

  for (const host of declaredHosts(page).filter((host) => !approved.includes(host)))
    items.push(
      <li>
        <p>
          The page wants to load from <strong>{host}</strong>, an outside server. Until{" "}
          {owner ? "you allow" : "the owner allows"} it, browsers block it. That server will see who
          visits.
        </p>
        {owner && (
          <Act action="allow-host" values={{ host }} label={`Allow ${host}`}>
            Allow
          </Act>
        )}
      </li>,
    );
  for (const { name, host } of missingSecrets(page))
    items.push(
      <li>
        <p>
          <strong>{name}</strong> has not been entered. The site needs it to fetch data from {host}.
        </p>
        <a class="button" href={`#secret-${name}`}>
          Enter it
        </a>
      </li>,
    );
  if (!owner && sources.some((source) => source.state === "waiting"))
    items.push(
      <li>
        <p>A source is waiting for a secret. Only the owner of the site can enter it.</p>
      </li>,
    );
  for (const source of sources.filter((source) => source.state === "failed"))
    items.push(
      <li>
        <p>
          The source <strong>{source.name}</strong> could not be refreshed: {source.message}
        </p>
        <Act action="refresh" values={{ source: source.name }} label={`Refresh ${source.name}`}>
          Refresh now
        </Act>
      </li>,
    );
  if (site.draftVersion > (site.liveVersion ?? 0)) {
    const last = site.lastChange;
    const access = describeAccess(draft as Manifest);
    const before = live ? describeAccess(live) : [];
    const changed = access.filter((sentence) => !before.includes(sentence));
    items.push(
      <li>
        <div class="stack tight">
          <p>
            <strong>Version {site.draftVersion}</strong> is a draft
            {last && (
              <>
                {" "}
                by {who(last.by, visit.user)}, <When at={last.at} now={visit.now} />
              </>
            )}
            .{" "}
            {site.liveVersion
              ? `Visitors still see version ${site.liveVersion}.`
              : "Nothing is published yet."}
          </p>
          {changed.length > 0 && (
            <>
              <p>Publishing sets who can do what with its data:</p>
              <AccessList sentences={changed} />
            </>
          )}
        </div>
        <Act
          action="approve-agent"
          values={{ version: site.draftVersion, live: site.liveVersion ?? 0, address: site.url }}
          confirm={`Allow Agent Kit to publish version ${site.draftVersion} at ${site.url} once in the next ten minutes?`}
        >
          Approve this draft for Agent Kit
        </Act>
        <Act action="publish" values={{ version: site.draftVersion }}>
          Publish version {site.draftVersion}
        </Act>
      </li>,
    );
  }
  if (!items.length) return null;
  return (
    <section class="notice stack" aria-labelledby="attention-title">
      <h2 id="attention-title">Needs attention</h2>
      <ul class="list">{items}</ul>
    </section>
  );
}

const AccessList = ({ sentences }: { sentences: string[] }) => (
  <ul class="bullets">
    {sentences.map((sentence) => (
      <li>{sentence}</li>
    ))}
  </ul>
);

// ---------------------------------------------------------------------------------------------

/** With an owner key there is nobody else, and a site of one person alone stays with them. */
const canShare = (site: SiteWithRole, { people }: Visit) =>
  site.organization !== null && people.kind !== "me";

function Sharing({ page, visit }: Props) {
  const { site, live, draft } = page;
  const manifest = live ?? draft;
  const sentences = manifest ? describeAccess(manifest) : [];
  return (
    <Section id="sharing" title="Sharing">
      <Sharers site={site} visit={visit} />
      <h3>What they can do with its data</h3>
      {sentences.length > 0 ? (
        <AccessList sentences={sentences} />
      ) : (
        <p>{manifest ? "This site stores no data." : "That is known once it is published."}</p>
      )}
    </Section>
  );
}

function Sharers({ site, visit }: { site: SiteWithRole; visit: Visit }) {
  const owner = site.role === "owner";
  if (canShare(site, visit))
    return (
      <>
        <p class="prose">
          <Audience site={site} visit={visit} />{" "}
          {owner
            ? "Whoever can view opens the published site. Whoever can edit also changes it, and sees its drafts and all of its data."
            : "Only an owner can change that."}
        </p>
        <agent-share src={`/sites/${site.id}/sharing`}>
          {owner ? "Share" : "Who has access"}
        </agent-share>
      </>
    );
  if (site.organization === null)
    return <p>This site is yours alone. It belongs to no organization, so it cannot be shared.</p>;
  return site.visibility === "public" ? (
    <>
      <p>{openTo(site, visit)}</p>
      <Act action="close">Open it only to me</Act>
    </>
  ) : (
    <>
      <p>{openTo(site, visit)}</p>
      <Act
        action="open"
        confirm="Everyone on the internet will be able to open the published site, without signing in."
      >
        Open it to everyone
      </Act>
    </>
  );
}

// ---------------------------------------------------------------------------------------------

const FIRST_VERSIONS = 6;

function Versions({ page: { site, history }, visit }: Props) {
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
              values={{ version: version.number }}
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

// ---------------------------------------------------------------------------------------------

function Data({ page: { site, draft, stats } }: Props) {
  return (
    <Section id="data" title="Data">
      {stats.length === 0 && <p>This site stores no data.</p>}
      <ul class="list">
        {stats.map(({ collection, documents, undeclared }) => (
          <li>
            <div>
              <h3>
                {undeclared ? (
                  collection
                ) : (
                  <a href={`/sites/${site.id}/data/${encodeURIComponent(collection)}`}>
                    {collection}
                  </a>
                )}
              </h3>
              <small>
                {undeclared
                  ? "Left over: the newest version of the site no longer uses it."
                  : draft?.collections[collection]?.description}
              </small>
            </div>
            <span>{count(documents, "entry", "entries")}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------

function Sources({ page, visit }: Props) {
  const { sources, secrets } = page;
  const missing = missingSecrets(page);
  return (
    <Section id="sources" title="Sources">
      <p class="prose quiet">
        {sources.length
          ? "Data this server fetches for the site."
          : "This site fetches nothing from other servers on a schedule."}
      </p>
      <ul class="list">
        {sources.map((source) => (
          <li>
            <div class="stack tight">
              <h3>{source.name}</h3>
              <p>
                <SourceState source={source} now={visit.now} />
              </p>
              {source.message && source.state !== "waiting" && <small>{source.message}</small>}
            </div>
            <Act action="refresh" values={{ source: source.name }} label={`Refresh ${source.name}`}>
              Refresh now
            </Act>
          </li>
        ))}
      </ul>
      {secrets && (secrets.length > 0 || missing.length > 0 || sources.length > 0) && (
        <>
          <h3 id="secrets">Secrets</h3>
          <p class="prose quiet">
            Keys the sources use. Each is sent to one host only, and nobody can read it back: not
            you, not an agent, not the page.
          </p>
          {missing.map((secret) => (
            <SecretForm {...secret} />
          ))}
          <ul class="list">
            {secrets.map((secret) => (
              <li>
                <div>
                  <h3>{secret.name}</h3>
                  <small>
                    For {secret.host}, entered <When at={secret.createdAt} now={visit.now} />
                  </small>
                </div>
                <Act
                  action="delete-secret"
                  values={{ name: secret.name }}
                  look="text"
                  label={`Delete ${secret.name}`}
                  confirm={`Delete ${secret.name}? Sources that use it stop working until you enter it again.`}
                >
                  Delete
                </Act>
                <details class="wide">
                  <summary>Replace {secret.name}</summary>
                  <div class="inside">
                    <SecretForm name={secret.name} host={secret.host} />
                  </div>
                </details>
              </li>
            ))}
          </ul>
          <details>
            <summary>Add another secret</summary>
            <div class="inside">
              <SecretForm />
            </div>
          </details>
        </>
      )}
    </Section>
  );
}

function SourceState({ source, now }: { source: SourceStatus; now: Date }) {
  const next = source.nextRunAt && (
    <>
      {" "}
      Next: <When at={source.nextRunAt} now={now} />.
    </>
  );
  const last = source.lastRunAt && <When at={source.lastRunAt} now={now} />;
  switch (source.state) {
    case "never_run":
      return <>Has not run yet.{next}</>;
    case "ok":
      return (
        <>
          <span class="live">Working.</span> Refreshed {last}.{next}
        </>
      );
    case "failed":
      return (
        <>
          <span class="failed">Failed</span> {last}.{next}
        </>
      );
    case "waiting":
      return <>Waiting for a secret.</>;
  }
}

/** With a name it is for one secret, whose name and host are not up for editing. */
function SecretForm({ name, host }: { name?: string; host?: string }) {
  return (
    <form method="post" class="stack" id={name && `secret-${name}`}>
      {name ? (
        <>
          <input type="hidden" name="name" value={name} />
          <input type="hidden" name="host" value={host} />
        </>
      ) : (
        <>
          <Field
            label="Name"
            name="name"
            id="new-secret-name"
            required
            pattern="[A-Z][A-Z0-9_]*"
            autocomplete="off"
            hint="As site.json refers to it, such as WEATHER_KEY."
          />
          <Field
            label="Host"
            name="host"
            id="new-secret-host"
            required
            autocomplete="off"
            hint="The only server it is sent to, such as api.example.com."
          />
        </>
      )}
      <Field
        label={name ? `${name} for ${host}` : "Value"}
        name="value"
        id={`value-${name ?? "new"}`}
        type="password"
        required
        autocomplete="off"
      />
      <button type="submit" name="do" value="secret" class="main">
        Save secret
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------

function Hosts({ page }: Props) {
  const { site, approved } = page;
  const hosts = [...new Set([...declaredHosts(page), ...approved])];
  const owner = site.role === "owner";
  return (
    <Section id="hosts" title="Outside hosts">
      <p class="prose quiet">
        {hosts.length
          ? "Servers the page loads things from, such as maps or fonts. Browsers block all others."
          : "The page loads nothing from other servers."}
      </p>
      <ul class="list">
        {hosts.map((host) => {
          const allowed = approved.includes(host);
          return (
            <li>
              <div>
                <h3>{host}</h3>
                <small>{allowed ? "Allowed" : "Blocked until the owner allows it"}</small>
              </div>
              {owner && (
                <Act
                  action={allowed ? "remove-host" : "allow-host"}
                  values={{ host }}
                  look={allowed ? "text" : undefined}
                  label={`${allowed ? "Remove" : "Allow"} ${host}`}
                  confirm={
                    allowed
                      ? `Stop the page loading from ${host}? Parts of it may break.`
                      : undefined
                  }
                >
                  {allowed ? "Remove" : "Allow"}
                </Act>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------

const FIRST_ENTRIES = 8;

function Activity({ page: { activity }, visit }: Props) {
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
      return `named it ${detail.name}, at the address ${detail.slug}`;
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

// ---------------------------------------------------------------------------------------------

function Manage({ site }: { site: SiteWithRole }) {
  const owner = site.role === "owner";
  const editor = atLeast(site.role, "editor");
  return (
    <Section id="manage" title={editor ? "Download and settings" : "Download"}>
      <form method="post" class="stack">
        <p class="prose">
          The archive runs on any other Agent Sites server, or open it and use the files elsewhere.
        </p>
        {editor && (
          <label class="choice">
            <input type="checkbox" name="data" value="yes" />
            <span>
              Include the data
              <small>Everything people entered, so keep the file safe.</small>
            </span>
          </label>
        )}
        <button type="submit" name="do" value="download">
          Download
        </button>
      </form>
      {editor && (
        <details>
          <summary>Rename</summary>
          <form method="post" class="stack inside">
            <Field
              label="Name"
              name="name"
              id="site-name"
              value={site.name}
              required
              maxlength={100}
            />
            {owner && (
              <Field
                label="Address"
                name="slug"
                value={site.slug}
                required
                pattern="[a-z0-9](-?[a-z0-9])*"
                autocapitalize="none"
                hint="Lowercase letters, digits and hyphens. After a change, links to the old address stop working."
              />
            )}
            <button type="submit" name="do" value="rename">
              Save
            </button>
          </form>
        </details>
      )}
      {owner && (
        <details>
          <summary>Move to trash</summary>
          <div class="inside stack">
            <p class="prose">
              Nobody can open the site from then on. You can restore it, with its data and versions,
              for 30 days. After that it is gone.
            </p>
            <Act
              action="trash"
              look="danger"
              confirm={`Take ${site.name} down and move it to trash?`}
            >
              Move to trash
            </Act>
          </div>
        </details>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------

async function change(visit: Visit, id: string, form: FormData): Promise<Response> {
  const { services, user, config } = visit;
  const { sites, sources, transfer } = services;
  const here = `/sites/${id}`;
  switch (form.get("do")) {
    case "approve-agent": {
      await sites.approvePublication(
        user,
        id,
        Number(form.get("version")),
        Number(form.get("live")) || null,
        String(form.get("address")),
      );
      return done(here, "approved");
    }
    case "publish": {
      const version = Number(form.get("version"));
      if (!Number.isInteger(version) || version < 1) throw unknownForm();
      await sites.publish(user, id, version);
      return done(here, "published");
    }
    case "open":
      await sites.share(user, id, { principal: "everyone", role: "viewer" });
      return done(here, "opened");
    case "close":
      await sites.unshare(user, id, "everyone");
      return done(here, "closed");
    case "allow-host":
      await sites.setHostApproval(user, id, text(form, "host", "the host"), true);
      return done(here, "allowed");
    case "remove-host":
      await sites.setHostApproval(user, id, text(form, "host", "the host"), false);
      return done(here, "blocked");
    case "refresh": {
      const status = await sources.refresh(user, id, text(form, "source", "the source"));
      return done(here, status.state === "ok" ? "refreshed" : "refresh-failed");
    }
    case "secret":
      await sources.setSecret(user, id, {
        name: text(form, "name", "the name of the secret"),
        host: text(form, "host", "the host it is for"),
        value: text(form, "value", "the value of the secret"),
      });
      return done(here, "secret");
    case "delete-secret":
      await sources.deleteSecret(user, id, text(form, "name", "the name of the secret"));
      return done(here, "secret-deleted");
    case "rename": {
      const renamed = await sites.rename(user, id, {
        name: text(form, "name", "a name"),
        // Editors get no address field; only the owner may change it.
        ...(form.has("slug") && { slug: text(form, "slug", "an address") }),
      });
      // `here` may be the old address.
      return done(`/sites/${renamed.id}`, "renamed");
    }
    case "trash":
      await sites.trash(user, id);
      return done("/trash", "trashed");
    case "download": {
      const { url } = await transfer.createDownload(user, id, {
        includeData: form.get("data") === "yes",
      });
      if (new URL(url).origin !== config.appOrigin)
        throw new SiteError("upstream", "The download link was not for this server.");
      return redirect(url);
    }
    default:
      throw unknownForm();
  }
}
