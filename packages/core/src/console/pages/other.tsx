import { Effect } from "effect";
import { Sites, Transfer } from "../../contracts.ts";
import { refuse } from "../../errors.ts";
import { siteOrigin } from "../../http/respond.ts";
import { certain } from "../../library.ts";
import { Field, htmlPage } from "../layout.tsx";
import { Act, done, Flash, type PageHandler, text, When } from "./shared.tsx";

export const trashPage: PageHandler = Effect.fn("console.trash")(function* (
  { user, viewer, url, now },
  form,
) {
  const service = yield* Sites;
  if (form) {
    const id = yield* Effect.fromResult(text(form, "site", "the site"));
    const site = yield* service.restore(user, id);
    return done(`/sites/${site.id}`, "restored");
  }
  const sites = yield* service.listTrash(user);
  return htmlPage({
    title: "Trash",
    user: viewer,
    tab: "trash",
    children: (
      <>
        <Flash url={url} />
        <div class="stack prose">
          <h1>Trash</h1>
          <p>
            {sites.length
              ? "Nobody can open these. Each can be restored, with its data and versions, for 30 days after it was moved here."
              : "Nothing here. A site you move to trash can be restored for 30 days."}
          </p>
        </div>
        <ul class="list">
          {sites.map((site) => (
            <li>
              <div>
                <h2>{site.name}</h2>
                <small>
                  {new URL(site.url).host}, last changed <When at={site.updatedAt} now={now} />
                </small>
              </div>
              <Act action="restore" values={{ site: site.id }} label={`Restore ${site.name}`}>
                Restore
              </Act>
            </li>
          ))}
        </ul>
      </>
    ),
  });
});

export const importPage: PageHandler = Effect.fn("console.import")(function* (
  { user, viewer },
  form,
) {
  if (form) {
    const archive = form.get("archive");
    if (!(archive instanceof File) || !archive.size)
      return yield* refuse("invalid", "Choose the .tar.gz file of the site, then try again.");
    const name = form.get("name");
    const organization = form.get("organization");
    const bytes = yield* certain(() => archive.arrayBuffer());
    const site = yield* (yield* Transfer).importSite(user, new Uint8Array(bytes), {
      ...(typeof name === "string" && name.trim() && { name: name.trim() }),
      // Empty is the choice "Only me", and missing means that there was nothing to choose.
      ...(typeof organization === "string" && { organization: organization || null }),
    });
    return done(`/sites/${site.id}`, "imported");
  }
  const { organizations } = user.identity;
  return htmlPage({
    title: "Import a site",
    user: viewer,
    tab: "sites",
    children: (
      <>
        <div class="stack prose">
          <h1>Import a site</h1>
          <p>
            Takes an archive downloaded from any Agent Sites server and makes a new site from it,
            with its data if the archive has any. People and secrets are never in an archive, so add
            those again afterwards.
          </p>
        </div>
        <form method="post" enctype="multipart/form-data" class="stack">
          <Field
            label="Archive"
            name="archive"
            type="file"
            accept=".gz,.tgz,application/gzip"
            hint="A file ending in .tar.gz"
            required
          />
          <Field
            label="New name"
            name="name"
            maxlength={100}
            hint="Leave empty to keep its name."
          />
          {organizations.length > 1 && (
            <div class="field">
              <label for="organization">Belongs to</label>
              <select id="organization" name="organization" aria-describedby="organization-hint">
                {organizations.map(({ id, name }) => (
                  <option value={id}>{name}</option>
                ))}
                <option value="">Only me</option>
              </select>
              <small id="organization-hint">
                It can be shared with the people of that organization, and stays there for good.
              </small>
            </div>
          )}
          <button type="submit" class="main">
            Import
          </button>
        </form>
      </>
    ),
  });
});

/** `/` for somebody who is not signed in. */
export const doorPage = () =>
  htmlPage({
    title: "Sign in",
    user: null,
    narrow: true,
    children: (
      <div class="stack">
        <h1>Sites your agents build</h1>
        <p>Your agent makes the site, and you decide who can open it.</p>
        <a class="button main" href="/access/signin?return=/">
          Sign in
        </a>
      </div>
    ),
  });

/** What visitors sent with the report link on a site. */
export const reportsPage: PageHandler = Effect.fn("console.reports")(function* ({
  config,
  user,
  viewer,
  now,
}) {
  const reports = yield* (yield* Sites).reports(user);
  return htmlPage({
    title: "Reports",
    user: viewer,
    tab: "reports",
    children: (
      <>
        <div class="stack prose">
          <h1>Reports</h1>
          <p>
            {reports.length
              ? "What people wrote after choosing Report on a public site of your organization. Anyone can write one, so treat them as claims to check."
              : "Nobody has reported a site."}
          </p>
        </div>
        <ul class="list">
          {reports.map(({ site, at, by, detail }) => (
            <li>
              <div class="stack tight">
                <h2>
                  <a href={siteOrigin(config, site.slug, false)}>{site.name}</a>
                </h2>
                {typeof detail.reason === "string" && <p class="prose">{detail.reason}</p>}
                <small>
                  {by.label}, <When at={at} now={now} />
                </small>
              </div>
            </li>
          ))}
        </ul>
      </>
    ),
  });
});
