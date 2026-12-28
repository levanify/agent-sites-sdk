import { SiteError } from "../../errors.ts";
import { Field, htmlPage } from "../layout.tsx";
import {
  Act,
  done,
  Flash,
  once,
  ownAccounts,
  type PageHandler,
  Plate,
  Section,
  text,
  unknownForm,
  When,
} from "./shared.tsx";

/** The accounts service refuses these calls for anyone who is not an admin. */
export const peoplePage: PageHandler = async (visit, form) => {
  const { services, config, user, viewer, url } = visit;
  const accounts = ownAccounts(services);
  if (form?.get("do") === "remove") {
    await accounts.removeUser(user, text(form, "user", "the person"));
    return done("/people", "person-removed");
  }
  if (form) {
    if (form.get("do") !== "create-link") throw unknownForm();
    const email = text(form, "email", "an email address");
    const link = await accounts.createSignInLink(user, {
      email,
      name: text(form, "name", "a name"),
    });
    return once(visit, {
      title: "Sign-in link",
      tab: "people",
      text: link.url,
      label: "the sign-in link",
      back: "/people",
      children: (
        <p>
          Send this to {email} yourself: this server sends no email. It works once and signs in
          whoever opens it, so send it to nobody else.
        </p>
      ),
    });
  }
  const people = await accounts.listUsers(user);
  return htmlPage({
    title: "People",
    user: viewer,
    tab: "people",
    children: (
      <>
        <Flash url={url} />
        <h1>People</h1>
        <Section id="users" title="On this server">
          <ul class="list">
            {people.map((person) => (
              <li>
                <div>
                  <h3>{person.name}</h3>
                  <small>{person.email}</small>
                </div>
                {person.isAdmin ? (
                  <span>Admin</span>
                ) : (
                  <div class="row">
                    {person.guest && <span>Guest</span>}
                    <Act
                      action="remove"
                      values={{ user: person.id }}
                      look="text"
                      label={`Remove ${person.name} from this server`}
                      confirm={`Remove ${person.name} from this server? Everything they are signed in to and every agent they connected stops at once. Their sites close and move to your trash, where you can restore them for 30 days.${
                        config.oidc
                          ? " They can come back through your sign-in provider, so remove them there first."
                          : ""
                      }`}
                    >
                      Remove
                    </Act>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Section>
        <Section id="add" title="Let someone in">
          <p class="prose">
            Creates a link that signs the person in and makes them a member, with a new account if
            they have none. Members open sites shared with every member and make their own. Guests
            came through an invite to a site and open only the sites they were added to. To make a
            guest a member, create a link for their email address.
          </p>
          <form method="post" class="stack">
            <Field label="Name" name="name" required maxlength={100} autocomplete="off" />
            <Field label="Email" name="email" type="email" required autocomplete="off" />
            <button type="submit" name="do" value="create-link" class="main">
              Create sign-in link
            </button>
          </form>
        </Section>
      </>
    ),
  });
};

/** With Agent Access: for the admins of an organization, also what nobody shared with them. */
export const administeredPage: PageHandler = async ({ services, user, viewer, now }) => {
  const sites = await services.sites.listAdministered(user);
  if (!viewer.accessUrl || !viewer.isAdmin)
    throw new SiteError("not_found", "There is no page at this address.");
  return htmlPage({
    title: "All sites",
    user: viewer,
    tab: "all",
    children: (
      <>
        <div class="stack prose">
          <h1>All sites</h1>
          <p>
            {sites.length
              ? "Every site of the organizations you are an admin of. You can manage each one, for example when its owner has left. To open a private one, share it with yourself first. Its other owners can see that you did."
              : "Nobody in your organization has made a site yet."}
          </p>
        </div>
        <ul class="sites">
          {sites.map((site) => (
            <li>
              <Plate site={site} />
              <div class="stack tight">
                <h2>
                  <a href={`/sites/${site.id}`}>{site.name}</a>
                </h2>
                <small>
                  Changed <When at={site.updatedAt} now={now} />
                </small>
              </div>
            </li>
          ))}
        </ul>
      </>
    ),
  });
};
