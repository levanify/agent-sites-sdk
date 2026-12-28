import type { Child } from "hono/jsx";
import type {
  AccountsService,
  Attribution,
  Role,
  Services,
  SiteWithRole,
  UserActor,
  Visibility,
} from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import type { Config } from "../../ports.ts";
import { Copy, htmlPage, type PageUser, type Tab } from "../layout.tsx";

/** What every page is given. The person is known to be signed in. */
export interface Visit {
  services: Services;
  config: Config;
  now: Date;
  url: URL;
  user: UserActor;
  /** The same person, as the page frame shows them. */
  viewer: PageUser;
}

/** `form` is null for GET. A successful POST answers with `done`, or `once` for a new link or key. */
export type PageHandler = (visit: Visit, form: FormData | null) => Promise<Response>;

/** Messages after a redirect. The address carries only the key, so nobody can put words here. */
const DONE = {
  published: "Published. Visitors see that version now.",
  visibility: "Saved who can open this site.",
  member: "Saved.",
  removed: "Removed. They can no longer open this site as a member.",
  "person-removed": "Removed from this server. Their sites are in your trash for 30 days.",
  allowed: "Allowed. The site can use that host now.",
  blocked: "Removed. The site can no longer use that host.",
  "data-restored":
    "The data is as it was then. What was there before is in the list of copies too.",
  "domain-added": "Added. Create the two DNS records, then check.",
  "domain-connected": "Connected. The site is served at that domain now.",
  "domain-removed": "Removed. The site is no longer served at that domain.",
  secret: "Secret saved. Refresh the source to use it now.",
  "secret-deleted": "Secret deleted.",
  refreshed: "Refreshed. The site has the new data.",
  "refresh-failed": "The refresh did not work. The reason is under Sources.",
  renamed: "Saved the name and address.",
  trashed: "Moved to trash. You can restore it for 30 days.",
  restored: "Restored.",
  imported: "Imported. Check who can open it, then publish it.",
  joined: "You have been added to this site.",
  disconnected: "Disconnected. It can no longer reach your sites.",
} as const;

/** For pages that exist only where this server has accounts of its own. */
export function ownAccounts({ accounts }: Services): AccountsService {
  if (!accounts) throw new SiteError("not_found", "There is no page at this address.");
  return accounts;
}

export const redirect = (location: string) =>
  new Response(null, {
    status: 303,
    headers: { Location: location, "Cache-Control": "no-store" },
  });

export const done = (path: string, message: keyof typeof DONE) =>
  redirect(`${path}?done=${message}`);

export const signIn = (returnTo: string) => `/signin?return=${encodeURIComponent(returnTo)}`;

export function Flash({ url }: { url: URL }) {
  const key = url.searchParams.get("done") ?? "";
  if (!Object.hasOwn(DONE, key)) return null;
  return (
    <p class={key === "refresh-failed" ? "flash bad" : "flash"} role="status">
      {DONE[key as keyof typeof DONE]}
    </p>
  );
}

/** Answers a form directly, without a redirect, so that a new link or key never sits in an address. */
export function once(
  visit: Visit,
  props: { title: string; tab: Tab; text: string; label: string; back: string; children: Child },
): Promise<Response> {
  return htmlPage({
    title: props.title,
    user: visit.viewer,
    tab: props.tab,
    children: (
      <div class="stack prose" data-once>
        <h1>{props.title}</h1>
        <Copy text={props.text} label={props.label} />
        {props.children}
        <a class="button main" href={props.back}>
          Done
        </a>
      </div>
    ),
  });
}

export function Section({ id, title, children }: { id: string; title: string; children: Child }) {
  return (
    <section class="section" id={id} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}</h2>
      <div class="stack">{children}</div>
    </section>
  );
}

/** One button that posts to this page. `confirm` is asked first when JavaScript is available. */
export function Act({
  action,
  values = {},
  look,
  confirm,
  label,
  children,
}: {
  action: string;
  values?: Record<string, string | number>;
  look?: "main" | "danger" | "text";
  confirm?: string;
  /** For screen readers, when the visible words repeat down a list. */
  label?: string;
  children: Child;
}) {
  return (
    <form method="post">
      {Object.entries(values).map(([name, value]) => (
        <input type="hidden" name={name} value={String(value)} />
      ))}
      <button
        type="submit"
        name="do"
        value={action}
        class={look}
        data-confirm={confirm}
        aria-label={label}
      >
        {children}
      </button>
    </form>
  );
}

/** A site's address as a street sign. Solid once live, dashed while only a draft. */
export function Plate({ site, big }: { site: SiteWithRole; big?: boolean }) {
  const live = site.liveVersion !== null;
  const { host } = new URL(site.url);
  const label = host.split(".")[0] as string;
  const words = (
    <>
      {label}
      <small>{host.slice(label.length)}</small>
    </>
  );
  const look = `plate${live ? "" : " draft"}${big ? " big" : ""}`;
  if (!live && site.role === "viewer") return <span class={look}>{words}</span>;
  return (
    <a class={look} href={live ? site.url : site.draftUrl}>
      {words}
    </a>
  );
}

export const OPEN_TO: Record<Visibility, string> = {
  private: "Only people it is shared with",
  organization: "Every member of this server",
  public: "Anyone with the address",
};

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000],
  ["month", 2_592_000],
  ["week", 604_800],
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function When({ at, now }: { at: string; now: Date }) {
  const seconds = (Date.parse(at) - now.getTime()) / 1000;
  const unit = UNITS.find(([, size]) => Math.abs(seconds) >= size);
  return (
    <time datetime={at} title={`${at.slice(0, 16).replace("T", " ")} UTC`}>
      {unit ? relative.format(Math.trunc(seconds / unit[1]), unit[0]) : "just now"}
    </time>
  );
}

/** "Codex" for your own agent, "you" for yourself, the full label for everyone else. */
export function who(by: Attribution, user: UserActor): string {
  if (by.id !== `user:${user.userId}`) return by.label;
  if (by.origin !== "agent") return "you";
  const own = `${user.name} via `;
  return by.label.startsWith(own) ? by.label.slice(own.length) : by.label;
}

export const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

// Reading a form. Anything the page itself would not send is refused.

export function text(form: FormData, name: string, label: string): string {
  const value = form.get(name);
  if (typeof value !== "string" || !value.trim())
    throw new SiteError("invalid", `Fill in ${label}, then send the form again.`);
  return value.trim();
}

export function oneOf<T extends string>(form: FormData, name: string, allowed: readonly T[]): T {
  const value = form.get(name);
  if (!allowed.includes(value as T)) throw unknownForm();
  return value as T;
}

export const unknownForm = () =>
  new SiteError("invalid", "This page did not understand that form. Go back and try again.");

export const ROLES: Record<Role, string> = {
  owner: "Owner: everything, including sharing and secrets",
  editor: "Editor: change the site and its data",
  viewer: "Viewer: open the site",
};

export const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
