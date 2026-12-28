import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import type { OAuthScope } from "../contracts.ts";
import type { SiteError } from "../errors.ts";
import { STYLES } from "./styles.ts";

export interface PageUser {
  name: string;
  email: string;
  isAdmin?: boolean;
  /** Address of Agent Access, when that has their account. */
  accessUrl?: string;
}

export type Tab = "sites" | "all" | "connect" | "people" | "trash" | "reports";

interface PageProps {
  title: string;
  /** Null on pages for people who are not signed in: they get no navigation. */
  user: PageUser | null;
  /** The same nonce as in the Content-Security-Policy header. Get both from `pageHeaders`. */
  nonce: string;
  /** Marks the navigation entry this page belongs to. */
  tab?: Tab;
  /** One short column, for a single decision such as signing in or allowing an agent. */
  narrow?: boolean;
  /** Address of one more script, for this page only. */
  script?: string;
  children?: Child;
}

/** Enhancements only. Every form and every text to copy works without this script. */
const SCRIPT = `
for (const button of document.querySelectorAll("[data-copy]")) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    const source = button.parentElement.querySelector("pre");
    try {
      await navigator.clipboard.writeText(source.textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(source);
      button.textContent = "Selected";
    }
    button.ariaLabel = null;
    setTimeout(() => { button.textContent = "Copy"; button.ariaLabel = button.dataset.copy; }, 2000);
  });
}
const dialog = document.querySelector("dialog");
let waiting;
document.addEventListener("submit", (event) => {
  const text = event.submitter?.dataset.confirm;
  if (!text || waiting === event.submitter) return;
  event.preventDefault();
  waiting = event.submitter;
  dialog.querySelector("p").textContent = text;
  dialog.querySelector("[value=yes]").textContent = waiting.textContent;
  dialog.returnValue = "";
  dialog.showModal();
});
dialog.addEventListener("close", () => {
  if (dialog.returnValue === "yes") waiting.form.requestSubmit(waiting);
  waiting = undefined;
});
// Who can open the site is also said on the page, so it is loaded again once the dialog is closed.
const share = document.querySelector("agent-share");
share?.addEventListener("change", () => {
  share.shadowRoot.querySelector("dialog").onclose = () => location.reload();
});
// A page that answers a form directly shows something once. Reloading it must not send the form again.
if (document.querySelector("[data-once]")) history.replaceState(null, "", location.href);
`;

const ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2v20" stroke="#75877f" stroke-width="2.5"/><rect x="2" y="4" width="20" height="9" rx="2" fill="#0b5d45"/></svg>`,
  );

/** A complete HTML document. The caller renders it with `htmlPage`. */
export function Page({ title, user, nonce, tab, narrow, script, children }: PageProps) {
  return (
    <>
      {raw("<!doctype html>")}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>{`${title} | Agent Sites`}</title>
          <link rel="icon" href={ICON} />
          <style nonce={nonce}>{raw(STYLES)}</style>
        </head>
        <body>
          <a class="skip" href="#content">
            Skip to content
          </a>
          <header class="top">
            <div>
              <a class="brand" href="/">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 2v20" />
                  <rect x="2" y="4" width="20" height="9" rx="2" />
                </svg>
                Agent Sites
              </a>
              {user && <Navigation user={user} tab={tab} />}
            </div>
          </header>
          <main id="content" class={narrow ? "narrow" : undefined}>
            {children}
          </main>
          <dialog aria-labelledby="confirm-text">
            <form method="dialog">
              <p id="confirm-text" />
              <div class="row">
                <button type="submit" value="yes" class="main">
                  Continue
                </button>
                <button type="submit" value="no">
                  Cancel
                </button>
              </div>
            </form>
          </dialog>
          <script nonce={nonce}>{raw(SCRIPT)}</script>
          {script && <script type="module" nonce={nonce} src={script} />}
        </body>
      </html>
    </>
  );
}

function Navigation({ user, tab }: { user: PageUser; tab?: Tab }) {
  const links: [Tab, string, string][] = [
    ["sites", "/", "Sites"],
    ["connect", "/connect", "Agents"],
    ...(user.isAdmin
      ? ([
          user.accessUrl ? ["all", "/all", "All sites"] : ["people", "/people", "People"],
          ["reports", "/reports", "Reports"],
        ] as [Tab, string, string][])
      : []),
    ["trash", "/trash", "Trash"],
  ];
  return (
    <>
      <nav class="nav" aria-label="Main">
        {links.map(([id, href, label]) => (
          <a href={href} aria-current={id === tab ? "page" : undefined}>
            {label}
          </a>
        ))}
      </nav>
      <form class="account" method="post" action="/signout">
        <small class="name" title={user.email}>
          {user.name}
        </small>
        <button type="submit" class="text">
          Sign out
        </button>
      </form>
    </>
  );
}

/** Fresh nonce plus the headers every page is sent with. */
export function pageHeaders(): { nonce: string; headers: Record<string, string> } {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  return {
    nonce,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "img-src data:",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "X-Content-Type-Options": "nosniff",
      // Not `no-referrer`: browsers would then send `Origin: null` with our own forms.
      "Referrer-Policy": "same-origin",
    },
  };
}

/** Render a page to a response. Takes everything `Page` does except the nonce. */
export async function htmlPage(
  props: Omit<PageProps, "nonce">,
  init: { status?: number; headers?: Record<string, string> } = {},
): Promise<Response> {
  const { nonce, headers } = pageHeaders();
  const body = await (<Page {...props} nonce={nonce} />).toString();
  return new Response(body, {
    status: init.status ?? 200,
    headers: { ...headers, ...init.headers },
  });
}

/** An expected failure, said on a proper page with a way on. */
export function errorPage(
  error: Pick<SiteError, "status" | "message">,
  user: PageUser | null,
  back: { href: string; label: string },
): Promise<Response> {
  const title = {
    400: "That did not work",
    401: "Sign in first",
    403: "You cannot do that",
    404: "Not found",
    409: "Something changed in the meantime",
    413: "That is too big",
    429: "Too soon",
    502: "Another server did not answer",
  }[error.status];
  return htmlPage(
    {
      title,
      user,
      narrow: true,
      children: (
        <div class="stack">
          <h1>{title}</h1>
          <p>{error.message}</p>
          <a class="button main" href={back.href}>
            {back.label}
          </a>
        </div>
      ),
    },
    { status: error.status },
  );
}

/** A label, its input and an optional hint. Extra props go to the input. */
export function Field({
  label,
  hint,
  name,
  id = name,
  ...input
}: {
  label: string;
  hint?: string;
  name: string;
  id?: string;
  [attribute: string]: unknown;
}) {
  return (
    <div class="field">
      <label for={id}>{label}</label>
      <input
        id={id}
        name={name}
        type="text"
        aria-describedby={hint ? `${id}-hint` : undefined}
        {...input}
      />
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}

/** Text meant to be pasted elsewhere. */
export function Copy({ text, label }: { text: string; label: string }) {
  return (
    <div class="copy">
      <pre class="code">{text}</pre>
      <button type="button" data-copy={`Copy ${label}`} hidden aria-label={`Copy ${label}`}>
        Copy
      </button>
    </div>
  );
}

/** What each permission really allows, for whoever is asked to give it. */
const PERMISSIONS: Record<OAuthScope, { label: string; hint: string }> = {
  read: { label: "Read", hint: "See your sites, their files and their data." },
  write: {
    label: "Write",
    hint: "Create sites, and change their files and data. File changes stay a draft until published.",
  },
  publish: {
    label: "Publish",
    hint: "Put a version live, so that visitors see it. Move a site to the trash.",
  },
  offline_access: {
    label: "Stay connected",
    hint: "Keep working without asking again, until you disconnect it.",
  },
};

export function Permission({ scope, checked }: { scope: OAuthScope; checked: boolean }) {
  const { label, hint } = PERMISSIONS[scope];
  return (
    <label class="choice">
      <input type="checkbox" name="scope" value={scope} checked={checked} />
      <span>
        {label}
        <small>{hint}</small>
      </span>
    </label>
  );
}
