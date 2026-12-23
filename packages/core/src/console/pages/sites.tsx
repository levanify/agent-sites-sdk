import type { SiteWithRole } from "../../contracts.ts";
import { Copy, htmlPage } from "../layout.tsx";
import { AgentInstructions } from "./agents.tsx";
import { Flash, OPEN_TO, type PageHandler, Plate, type Visit, When, who } from "./shared.tsx";

const FIRST_REQUEST =
  "Use Agent Sites to make a one-page packing list for our trip that my family can tick off on their phones. Send me the link to the draft.";

export const sitesPage: PageHandler = async (visit) => {
  const { services, user, viewer, url, config } = visit;
  const sites = (await services.sites.list(user)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  if (!sites.length)
    return htmlPage({
      title: "Connect your first agent",
      user: viewer,
      tab: "sites",
      children: (
        <>
          <Flash url={url} />
          <div class="stack prose">
            <h1>
              Your agent builds the site.
              <br />
              This is where it lives.
            </h1>
            <p>
              Connect Claude, Codex or another agent, and ask it for something. The site it makes
              gets an address here. You decide who can open it, and any agent you connect can carry
              on with it.
            </p>
          </div>
          <ol class="steps">
            <li>
              <div class="stack">
                <h2>Connect the agent you use</h2>
                <AgentInstructions appOrigin={config.appOrigin} />
              </div>
            </li>
            <li>
              <div class="stack">
                <h2>Ask it for a site</h2>
                <p>In your own words, or start with this.</p>
                <Copy text={FIRST_REQUEST} label="the example request" />
              </div>
            </li>
            <li>
              <div class="stack">
                <h2>Open the draft, then publish it here</h2>
                <p>Nobody else can open a new site until you say so.</p>
              </div>
            </li>
          </ol>
          <p>
            Moving from another server? <a href="/import">Import a site</a>.
          </p>
        </>
      ),
    });

  const own = sites.filter((site) => site.role === "owner");
  const shared = sites.filter((site) => site.role !== "owner");
  return htmlPage({
    title: "Sites",
    user: viewer,
    tab: "sites",
    children: (
      <>
        <Flash url={url} />
        <h1>Sites</h1>
        {own.length > 0 && <SiteList title="Yours" sites={own} visit={visit} />}
        {shared.length > 0 && <SiteList title="Shared with you" sites={shared} visit={visit} />}
        <p>
          To add one, ask an agent you have <a href="/connect">connected</a>, or{" "}
          <a href="/import">import a site</a> from another server.
        </p>
      </>
    ),
  });
};

function SiteList({ title, sites, visit }: { title: string; sites: SiteWithRole[]; visit: Visit }) {
  return (
    <section class="stack">
      <h2>{title}</h2>
      <ul class="sites">
        {sites.map((site) => (
          <li>
            <Plate site={site} />
            <div class="stack tight">
              <h3>
                <a href={`/sites/${site.id}`}>{site.name}</a>
              </h3>
              <p>
                <State site={site} />
              </p>
              <small>
                {site.lastChange
                  ? `Changed by ${who(site.lastChange.by, visit.user)}, `
                  : "Created "}
                <When at={site.lastChange?.at ?? site.createdAt} now={visit.now} />
              </small>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function State({ site }: { site: SiteWithRole }) {
  if (site.liveVersion === null) return <>Draft only. Editors can open it.</>;
  return (
    <>
      <span class="live">Live.</span> {OPEN_TO[site.visibility]} can open it.
      {site.role !== "viewer" && site.draftVersion > site.liveVersion && " There is a newer draft."}
    </>
  );
}
