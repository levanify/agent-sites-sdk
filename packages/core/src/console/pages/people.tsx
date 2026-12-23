import { Field, htmlPage } from "../layout.tsx";
import { Flash, once, type PageHandler, Section, text, unknownForm } from "./shared.tsx";

/** The auth service refuses both calls for anyone who is not an admin. */
export const peoplePage: PageHandler = async (visit, form) => {
  const { services, user, viewer, url } = visit;
  if (form) {
    if (form.get("do") !== "create-link") throw unknownForm();
    const email = text(form, "email", "an email address");
    const link = await services.auth.createSignInLink(user, {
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
  const people = await services.auth.listUsers(user);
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
                {person.isAdmin && <span>Admin</span>}
              </li>
            ))}
          </ul>
        </Section>
        <Section id="add" title="Let someone in">
          <p class="prose">
            Creates a link that signs the person in, with a new account if they have none. Being on
            the server lets them open sites shared with everyone signed in, and make their own.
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
