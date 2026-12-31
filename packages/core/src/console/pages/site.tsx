import type { Child } from "@agent-kit/product/html/jsx-runtime";
import { describeAccess, type Manifest } from "@agent-sites/format";
import { Effect } from "effect";
import { atLeast } from "../../actors.ts";
import type { SiteWithRole } from "../../contracts.ts";
import { Field, htmlPage } from "../layout.tsx";
import {
  Act,
  count,
  Flash,
  openTo,
  type PageHandler,
  Plate,
  publishing,
  Section,
  type Visit,
  When,
  who,
} from "./shared.tsx";
import { change } from "./site-actions.ts";
import { Activity, Versions } from "./site-history.tsx";
import { declaredHosts, load, missingSecrets, type Props } from "./site-loaded.ts";
import { Hosts, Sources } from "./site-outside.tsx";

export const sitePage = (id: string): PageHandler =>
  Effect.fn("console.site")(function* (visit, form) {
    if (form) return yield* change(visit, id, form);
    const page = yield* load(visit, id);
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
  });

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
        <Act action="publish" values={publishing(site, site.draftVersion)}>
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
