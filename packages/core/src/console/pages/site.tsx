import { describeAccess, type Manifest, secretsUsed } from "@agent-sites/format";
import type { Child } from "hono/jsx";
import { atLeast } from "../../actors.ts";
import type {
  ActivityEntry,
  CollectionStats,
  Member,
  SecretSummary,
  SiteWithRole,
  SourceStatus,
  VersionSummary,
  Visibility,
} from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import { Field, htmlPage } from "../layout.tsx";
import {
  Act,
  capital,
  count,
  done,
  Flash,
  OPEN_TO,
  once,
  oneOf,
  type PageHandler,
  Plate,
  ROLES,
  redirect,
  Section,
  text,
  unknownForm,
  type Visit,
  When,
  who,
} from "./shared.tsx";

const VISIBILITIES: Record<Visibility, { name: string; means: string }> = {
  private: {
    name: "Only people you add",
    means: "They sign in to open it. Nobody else can.",
  },
  organization: {
    name: "Every member of this server",
    means:
      "Also people who join later. Guests, who are here because of an invite to a site, open only the sites they were added to.",
  },
  public: {
    name: "Anyone with the address",
    means: "No sign-in. People can pass the address on, and you cannot tell who opened it.",
  },
};

/** Everything the page shows, loaded for this person's role. Empty where the role may not look. */
interface Loaded {
  site: SiteWithRole;
  /** Rules visitors live under now, and those of the newest version. Null before either exists. */
  live: Manifest | null;
  /** Null for everyone but editors, as the draft itself is. */
  draft: Manifest | null;
  history: VersionSummary[];
  members: Member[];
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
      members: [],
      approved: [],
      stats: [],
      sources: [],
      secrets: null,
      activity: [],
    };
  const [history, members, approved, stats, status, secrets, activity] = await Promise.all([
    sites.history(user, site.id),
    sites.members(user, site.id),
    sites.unchecked.approvedHosts(site.id),
    draft
      ? data.stats({
          siteId: site.id,
          manifest: draft,
          actor: user,
          membership: site.membership,
        })
      : Promise.resolve([]),
    sources.status(user, site.id),
    site.role === "owner" ? sources.listSecrets(user, site.id) : null,
    sites.activity(user, site.id),
  ]);
  return { ...base, history, members, approved, stats, sources: status, secrets, activity };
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
      children: (
        <>
          <Flash url={visit.url} />
          <div class="stack">
            <h1>{site.name}</h1>
            <Plate site={site} big />
            <Opening site={site} />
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

function Opening({ site }: { site: SiteWithRole }) {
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
        <span class="live">Live.</span> {OPEN_TO[site.visibility]} can open it.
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

function Sharing({ page, visit }: Props) {
  const { site, live, draft, members } = page;
  const owner = site.role === "owner";
  const manifest = live ?? draft;
  const sentences = manifest ? describeAccess(manifest) : [];
  return (
    <Section id="sharing" title="Sharing">
      {owner ? (
        <form method="post" class="stack">
          <fieldset>
            <legend>Who can open it</legend>
            {(Object.keys(VISIBILITIES) as Visibility[]).map((key) => (
              <label class="choice">
                <input
                  type="radio"
                  name="visibility"
                  value={key}
                  checked={key === site.visibility}
                />
                <span>
                  {VISIBILITIES[key].name}
                  <small>{VISIBILITIES[key].means}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <button type="submit" name="do" value="visibility">
            Save
          </button>
        </form>
      ) : (
        <p>{OPEN_TO[site.visibility]} can open it. Only the owner can change that.</p>
      )}

      <h3>What they can do with its data</h3>
      {sentences.length > 0 ? (
        <AccessList sentences={sentences} />
      ) : (
        <p>{manifest ? "This site stores no data." : "That is known once it is published."}</p>
      )}

      {members.length > 0 && (
        <>
          <h3>People</h3>
          <ul class="list">
            {members.map((member) => (
              <li>
                <div>
                  <p>
                    {member.name}
                    {member.userId === visit.user.userId && " (you)"}
                  </p>
                  <small>{member.email}</small>
                </div>
                {owner && member.role !== "owner" ? (
                  <MemberControls member={member} />
                ) : (
                  <span>{ROLE_NAMES[member.role]}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {owner && (
        <details>
          <summary>Invite someone</summary>
          <form method="post" class="stack inside">
            <Field
              label="Email"
              name="email"
              type="email"
              required
              autocomplete="off"
              hint="You get a link to send yourself. It works only for this address."
            />
            <fieldset>
              <legend>What they may do</legend>
              {(["viewer", "editor"] as const).map((role) => (
                <label class="choice">
                  <input type="radio" name="role" value={role} checked={role === "viewer"} />
                  {ROLES[role]}
                </label>
              ))}
            </fieldset>
            <button type="submit" name="do" value="invite" class="main">
              Create invite link
            </button>
          </form>
        </details>
      )}
    </Section>
  );
}

const ROLE_NAMES = { owner: "Owner", editor: "Editor", viewer: "Viewer" };

function MemberControls({ member }: { member: Member }) {
  return (
    <form method="post" class="row">
      <input type="hidden" name="user" value={member.userId} />
      <select name="role" aria-label={`Role of ${member.name}`} class="short">
        {(["viewer", "editor"] as const).map((role) => (
          <option value={role} selected={role === member.role}>
            {ROLE_NAMES[role]}
          </option>
        ))}
      </select>
      <button type="submit" name="do" value="role" aria-label={`Save the role of ${member.name}`}>
        Save
      </button>
      <button
        type="submit"
        name="do"
        value="remove"
        class="text"
        aria-label={`Remove ${member.name}`}
        data-confirm={`Remove ${member.name} from this site?`}
      >
        Remove
      </button>
    </form>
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

function Activity({ page: { activity, members }, visit }: Props) {
  const list = (entries: ActivityEntry[]) => (
    <ul class="log">
      {entries.map((entry) => (
        <li>
          <span>
            <strong>{capital(who(entry.by, visit.user))}</strong> {describe(entry, members)}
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
function describe({ action, detail }: ActivityEntry, members: Member[]): string {
  const person = (id: string) => members.find(({ userId }) => userId === id)?.name ?? "someone";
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
    case "site.taken_over":
      return `removed ${detail.name} from this server, which moved the site to trash`;
    case "visibility.changed":
      return `opened it to: ${VISIBILITIES[detail.to].name.toLowerCase()}`;
    case "version.committed":
      return `made version ${detail.version}`;
    case "version.published":
      return `made version ${detail.version} live`;
    case "member.invited":
      return `invited ${detail.email} as ${detail.role}`;
    case "member.joined":
      return `joined as ${detail.role}`;
    case "member.changed":
      return `made ${person(detail.userId)} ${detail.role}`;
    case "member.removed":
      return `removed ${detail.name ?? person(detail.userId)}`;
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
    case "publish": {
      const version = Number(form.get("version"));
      if (!Number.isInteger(version) || version < 1) throw unknownForm();
      await sites.publish(user, id, version);
      return done(here, "published");
    }
    case "visibility":
      await sites.setVisibility(
        user,
        id,
        oneOf(form, "visibility", Object.keys(VISIBILITIES) as Visibility[]),
      );
      return done(here, "visibility");
    case "invite": {
      const email = text(form, "email", "an email address");
      const role = oneOf(form, "role", ["viewer", "editor"]);
      const { url } = await sites.invite(user, id, { email, role });
      return once(visit, {
        title: "Invite link",
        tab: "sites",
        text: url,
        label: "the invite link",
        back: here,
        children: (
          <p>
            Send this to {email} yourself: this server sends no email. It works once, for 7 days,
            and is not shown again.
          </p>
        ),
      });
    }
    case "role":
      await sites.setMember(
        user,
        id,
        text(form, "user", "the person"),
        oneOf(form, "role", ["viewer", "editor"]),
      );
      return done(here, "member");
    case "remove":
      await sites.setMember(user, id, text(form, "user", "the person"), null);
      return done(here, "removed");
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
