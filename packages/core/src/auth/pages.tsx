import { Field, htmlPage } from "../console/layout.tsx";
import type { UserActor } from "../contracts.ts";

export function signInPage(page: {
  returnTo: string;
  /** Nobody runs this server yet: ask who they are along with the owner key. */
  firstUse: boolean;
  oidc: { label: string } | null;
  problem?: string;
  status?: number;
}): Promise<Response> {
  const ownerForm = (
    <form method="post" action="/signin" class="stack">
      <input type="hidden" name="return" value={page.returnTo} />
      <Field
        label="Owner key"
        name="key"
        type="password"
        autocomplete="current-password"
        required
        hint="OWNER_KEY in this server's settings."
      />
      {page.firstUse && (
        <>
          <Field label="Your name" name="name" autocomplete="name" maxlength={100} required />
          <Field label="Your email" name="email" type="email" autocomplete="email" required />
        </>
      )}
      <button type="submit" class="main">
        {page.firstUse ? "Set up this server" : "Sign in with the owner key"}
      </button>
    </form>
  );
  return htmlPage(
    {
      title: "Sign in",
      user: null,
      narrow: true,
      children: (
        <div class="stack">
          <h1>{page.firstUse ? "Set up this server" : "Sign in"}</h1>
          {page.problem && (
            <p class="failed" role="alert">
              {page.problem}
            </p>
          )}
          {page.oidc && (
            <a
              class="button main"
              href={`/signin/oidc?return=${encodeURIComponent(page.returnTo)}`}
            >
              Continue with {page.oidc.label}
            </a>
          )}
          {page.firstUse ? (
            <>
              <p>The first person to enter the owner key runs this server.</p>
              {ownerForm}
            </>
          ) : (
            <>
              {!page.oidc && (
                <p>
                  Were you invited? Use the link you were sent, or ask the server's owner for one.
                </p>
              )}
              <details open={!page.oidc || page.problem !== undefined}>
                <summary>I run this server</summary>
                <div class="inside">{ownerForm}</div>
              </details>
            </>
          )}
        </div>
      ),
    },
    { status: page.status },
  );
}

/** Opening a link changes nothing: mail scanners and chat previews open links too. */
export const linkPage = (link: { email: string }) =>
  htmlPage({
    title: "Sign in",
    user: null,
    narrow: true,
    children: (
      <div class="stack">
        <h1>Sign in</h1>
        <p>
          You will be signed in as <strong>{link.email}</strong>. This link works once.
        </p>
        <form method="post">
          <button type="submit" class="main">
            Continue
          </button>
        </form>
      </div>
    ),
  });

export const messagePage = (status: number, title: string, message: string) =>
  htmlPage(
    {
      title,
      user: null,
      narrow: true,
      children: (
        <div class="stack">
          <h1>{title}</h1>
          <p>{message}</p>
          <a class="button main" href="/signin">
            Go to sign in
          </a>
        </div>
      ),
    },
    { status },
  );

const PERMISSIONS: Record<string, { label: string; hint: string }> = {
  read: { label: "Read", hint: "See your sites, their files and their data." },
  write: {
    label: "Write",
    hint: "Create sites, change files and data, and move a site to the trash. File changes stay a draft until published.",
  },
  publish: { label: "Publish", hint: "Put a version live, so that visitors see it." },
  offline_access: {
    label: "Stay connected",
    hint: "Keep working without asking again, until you disconnect it.",
  },
};

export async function consentPage(page: {
  user: UserActor;
  clientName: string;
  /** Host that vouches for the client's identity. Null when it registered itself. */
  verifiedHost: string | null;
  redirectUri: URL;
  scopes: string[];
  /** Signed by better-auth. Sent back untouched with the answer. */
  request: string;
}): Promise<Response> {
  const { redirectUri: to } = page;
  // The server accepts plain http only for this computer.
  const local = to.protocol === "http:";
  const web = local || to.protocol === "https:";
  const response = await htmlPage({
    title: "Allow access",
    user: null,
    narrow: true,
    children: (
      <form method="post" action="/oauth2/consent" class="stack">
        <h1>Allow {page.clientName} to use your sites?</h1>
        <p>
          {page.verifiedHost ? (
            <>
              This app is published by <strong>{page.verifiedHost}</strong>.
            </>
          ) : (
            <>The app chose this name itself. We cannot check it.</>
          )}{" "}
          Your answer goes to{" "}
          {local ? (
            <>
              <strong>a program on this computer</strong> ({to.host})
            </>
          ) : web ? (
            <strong>{to.host}</strong>
          ) : (
            <>
              the app on this device that opens <strong>{to.protocol}</strong> links
            </>
          )}
          . Continue only if you just started connecting from there.
        </p>
        <fieldset>
          <legend>It will be able to</legend>
          {page.scopes.map((scope) => (
            <label class="choice">
              <input type="checkbox" name="scope" value={scope} checked />
              <span>
                {PERMISSIONS[scope]?.label ?? scope}
                <small>{PERMISSIONS[scope]?.hint}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <p>
          This covers every site you can open, now and later, and never more than you can do
          yourself. You are signed in as {page.user.email}.
        </p>
        <input type="hidden" name="request" value={page.request} />
        <div class="row">
          <button type="submit" name="answer" value="allow" class="main">
            Allow
          </button>
          <button type="submit" name="answer" value="deny">
            Cancel
          </button>
        </div>
      </form>
    ),
  });
  // The answer is a redirect to the client, and Chrome applies `form-action` to redirects as well.
  // CSP cannot name an IPv6 host, so for [::1] only the scheme is given.
  const target = !web ? to.protocol : to.hostname.startsWith("[") ? "http:" : to.origin;
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  if (/^[a-z0-9.:/+-]+$/.test(target))
    response.headers.set(
      "Content-Security-Policy",
      policy.replace("form-action 'self'", `form-action 'self' ${target}`),
    );
  return response;
}
