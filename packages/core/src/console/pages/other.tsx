import type { UserActor } from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import { siteOrigin } from "../../http/respond.ts";
import type { Context } from "../../platform.ts";
import { Field, htmlPage, type PageUser } from "../layout.tsx";
import {
  Act,
  done,
  Flash,
  ownAccounts,
  type PageHandler,
  redirect,
  signIn,
  text,
  When,
} from "./shared.tsx";

export const trashPage: PageHandler = async ({ services, user, viewer, url, now }, form) => {
  if (form) {
    const site = await services.sites.restore(user, text(form, "site", "the site"));
    return done(`/sites/${site.id}`, "restored");
  }
  const sites = await services.sites.listTrash(user);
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
};

export const importPage: PageHandler = async ({ services, user, viewer }, form) => {
  if (form) {
    const archive = form.get("archive");
    if (!(archive instanceof File) || !archive.size)
      throw new SiteError("invalid", "Choose the .tar.gz file of the site, then try again.");
    const name = form.get("name");
    const organization = form.get("organization");
    const site = await services.transfer.importSite(
      user,
      new Uint8Array(await archive.arrayBuffer()),
      {
        name: (typeof name === "string" && name.trim()) || undefined,
        organization: typeof organization === "string" ? organization : undefined,
      },
    );
    return done(`/sites/${site.id}`, "imported");
  }
  const organizations = user.identity?.organizations ?? [];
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
              <label for="organization">Organization</label>
              <select id="organization" name="organization">
                {organizations.map(({ id, name }) => (
                  <option value={id}>{name}</option>
                ))}
              </select>
            </div>
          )}
          <button type="submit" class="main">
            Import
          </button>
        </form>
      </>
    ),
  });
};

/**
 * `/invites/{token}`, the one page open to people who are not signed in. Everything it does is a
 * POST, so a link preview cannot use the invite up.
 */
export async function invitePage(
  { services }: Pick<Context, "services">,
  token: string,
  user: UserActor | null,
  viewer: PageUser | null,
  form: FormData | null,
): Promise<Response> {
  const accounts = ownAccounts(services);
  const path = `/invites/${token}`;
  if (form && user) {
    const site = await services.sites.acceptInvite(user, token);
    return done(`/sites/${site.id}`, "joined");
  }
  const invitation = await services.sites.invitation(token);
  if (!invitation)
    throw new SiteError(
      "not_found",
      "This invitation was already used, withdrawn or has expired. Ask the person who sent it for a new one.",
    );
  if (form) return redirect((await accounts.signInLinkFor(invitation.email, path)) ?? signIn(path));

  const { siteName, email, role } = invitation;
  return htmlPage({
    title: "Invitation",
    user: viewer,
    narrow: true,
    children: (
      <div class="stack">
        <h1>You are invited to {siteName}</h1>
        <p>
          {role === "editor"
            ? "You will be able to open it and to change the site and its data."
            : "You will be able to open it."}{" "}
          The people who run it will see your name and email address, and your agents will trust
          what is on it. {user ? "Accept" : "Continue"} only if you know who sent you this.
        </p>
        <p>
          The invitation is for {email}.{user && ` You are signed in as ${user.email}.`}
        </p>
        <form method="post">
          <button type="submit" class="main">
            {user ? "Accept" : "Continue"}
          </button>
        </form>
      </div>
    ),
  });
}

/** What visitors sent with the report link on a site. */
export const reportsPage: PageHandler = async ({ services, config, user, viewer, now }) => {
  const reports = await services.sites.reports(user);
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
              ? "What people wrote after choosing Report on a site. Anyone can write one, so treat them as claims to check."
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
};
