/**
 * The services of the core and the types they share. Each service has one implementation, in the
 * folder named beside it. Services take an `Actor` and check permission themselves, so no caller
 * (console, MCP, site page, CLI) can forget to. The few methods that do not are in `sites.unchecked`.
 */
import type { Identity, SharedItem } from "@agent-access/client";
import type {
  AccessLevel,
  ArchivedDocument,
  ChangeKind,
  Manifest,
  Origin,
} from "@agent-sites/format";

// ---------------------------------------------------------------------------------------------
// Who is acting

export type Role = "owner" | "editor" | "viewer";
/** What a person can allow an agent, in the order it is shown. Every list of permissions comes from here. */
export const SCOPES = ["read", "write", "publish"] as const;
export type Scope = (typeof SCOPES)[number];
/** What an app can ask for. `offline_access` is OAuth's name for staying connected. */
export const OAUTH_SCOPES = [...SCOPES, "offline_access"] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

interface Person {
  userId: string;
  name: string;
  email: string;
  /**
   * Got the account from an invite to a site, so nobody who runs this server has vouched for them.
   * A guest opens the sites they were added to and public ones, and cannot make sites or invite.
   * With Agent Access: is in no organization.
   */
  guest: boolean;
  /**
   * With Agent Access only: the organizations they are in, and the principals that sites are shared
   * with. For an agent, only those of the organization it was allowed.
   */
  identity?: Identity;
}
/** A person using the console or a site while signed in. */
export interface UserActor extends Person {
  kind: "user";
}
/** An agent holding a token a person granted. It can never do more than that person. */
export interface AgentActor extends Person {
  kind: "agent";
  /** OAuth client or API key, for the activity log and revocation. */
  clientId: string;
  /** For people: "Claude Code", "Codex", or the name given to an API key. */
  clientName: string;
  scopes: Scope[];
  /** Null means every site the person can open. */
  siteIds: string[] | null;
}
/** Someone who opened a site without signing in. The id is random and only valid on that site. */
export interface VisitorActor {
  kind: "visitor";
  visitorId: string;
}
/** The host itself: scheduled refreshes, imports. */
export type SystemActor = { kind: "system" } & (
  | { reason: "import" | "schedule" }
  | { reason: "source" /** Its name in site.json. */; source: string }
);
export type Actor = UserActor | AgentActor | VisitorActor | SystemActor;

/** Stored with every version, document and activity entry. */
export interface Attribution {
  origin: Origin;
  /** Stable id used by the `author` rule: `user:<id>`, `visitor:<id>`, `source:<name>`, `import`. */
  id: string;
  /** "Long", "Long via Codex", "Visitor", "Source weather". */
  label: string;
}

// ---------------------------------------------------------------------------------------------
// Sites, members, versions                                                        -> src/sites/

/**
 * `organization`: every member of this server, but not guests. Not used with Agent Access, where an
 * organization is one of those a site is shared with. Only a person can change it, never an agent.
 */
export type Visibility = "private" | "organization" | "public";

export interface Site {
  id: string;
  slug: string;
  name: string;
  /** Who made it. With Agent Access, others may own it too. */
  ownerId: string;
  /** With Agent Access, the organization it belongs to. */
  organizationId: string | null;
  visibility: Visibility;
  /** Newest version, live or not. 0 before the first commit. */
  draftVersion: number;
  /** Version visitors see. Null until first published. */
  liveVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SiteWithRole extends Site {
  /** What they may do with the site. A stranger who can open it counts as a viewer. */
  role: Role;
  /**
   * The role they were given on it, or null for a stranger. This, and never `role`, decides about
   * data: a collection open to `viewer` is not open to everyone who can open a public site.
   */
  membership: Role | null;
  /** Where it is served. `draftUrl` opens the newest version, for editors only. */
  url: string;
  draftUrl: string;
  /** From the newest version. Null before the first commit, and for strangers: it names a person. */
  lastChange: { by: Attribution; at: string } | null;
}

export interface Member {
  /** With Agent Access a principal, which may stand for a group or an organization. */
  userId: string;
  name: string;
  email: string;
  role: Role;
}

export interface FileEntry {
  hash: string;
  size: number;
}
/** path -> entry */
export type FileTree = Record<string, FileEntry>;

export interface Version {
  number: number;
  message: string;
  by: Attribution;
  createdAt: string;
  files: FileTree;
  manifest: Manifest;
}
export type VersionSummary = Omit<Version, "files" | "manifest"> & {
  fileCount: number;
  live: boolean;
};

export type FileChange =
  | { path: string; content: Uint8Array | string }
  /** Replace text that occurs exactly once in the current file. Edits apply in order. */
  | { path: string; edits: { oldText: string; newText: string }[] }
  | { path: string; delete: true };

export interface PublishResult {
  site: SiteWithRole;
  version: number;
  /** From `describeAccess`. */
  access: string[];
  /** Hosts in the manifest the owner has not approved yet; the page cannot reach them until then. */
  hostsAwaitingApproval: string[];
  /** Secret names sources need that nobody has entered yet. */
  secretsMissing: string[];
  /** Console page where a person settles the two lists above, or shares the site. */
  consoleUrl: string;
}

/** A domain of the owner's own, where the live version is served besides the site's usual address. */
export interface Domain {
  host: string;
  /** The TXT record that proves to this server that the domain is theirs. */
  record: { name: string; value: string };
  /** Null until the record was seen. Nothing is served there before. */
  verifiedAt: string | null;
}

export interface SitesService {
  list(actor: Actor): Promise<SiteWithRole[]>;
  /** With Agent Access: every site of the organizations this person is an admin of. */
  listAdministered(actor: UserActor): Promise<SiteWithRole[]>;
  /** By id, slug or connected domain. Throws `not_found` for both missing and not permitted. Needs `minimum`, default viewer. */
  get(actor: Actor, idOrSlug: string, minimum?: Role): Promise<SiteWithRole>;
  /** `organization`, by id, is needed only from a person who is in several. */
  create(
    actor: Actor,
    input: { name: string; slug?: string; organization?: string },
  ): Promise<SiteWithRole>;
  rename(
    actor: Actor,
    siteId: string,
    input: { name?: string; slug?: string },
  ): Promise<SiteWithRole>;
  /** Moves to trash: stops serving at once, can be restored for 30 days. Owner only. */
  trash(actor: Actor, siteId: string): Promise<void>;
  restore(actor: Actor, siteId: string): Promise<SiteWithRole>;
  listTrash(actor: Actor): Promise<SiteWithRole[]>;

  /**
   * A version this person may read, by default the newest one. Editors may read any. Everyone else
   * gets the live one, without site.json: it names the site's sources and their addresses.
   */
  readVersion(site: SiteWithRole, number?: number): Promise<Version>;
  history(actor: Actor, siteId: string): Promise<VersionSummary[]>;
  /**
   * Make a new draft version from `baseVersion`. Throws `conflict` with `{ currentVersion }` when
   * someone else committed first. `replaceAll` drops files that are not in `changes`.
   * The result must contain a valid site.json.
   */
  commit(
    actor: Actor,
    siteId: string,
    input: { baseVersion: number; changes: FileChange[]; message: string; replaceAll?: boolean },
  ): Promise<Version>;
  /** Point visitors at a version; an older one is a rollback. Data is not rolled back. */
  publish(actor: Actor, siteId: string, version: number): Promise<PublishResult>;

  // People only: these throw `forbidden` for agents, whatever their scopes.
  /** With Agent Access, what its share dialog reads and changes. The five after it then refuse. */
  sharing(actor: UserActor, siteId: string): Promise<SharedItem>;
  setVisibility(actor: Actor, siteId: string, visibility: Visibility): Promise<SiteWithRole>;
  /**
   * Change the role of someone on the site, or remove them. Nobody is added this way: an agent
   * trusts the sites its person belongs to, so joining takes an invite that the person accepts.
   */
  setMember(actor: Actor, siteId: string, userId: string, role: Role | null): Promise<void>;
  /** Returns the link to send. One use, 7 days. The server sends no email. */
  invite(
    actor: Actor,
    siteId: string,
    input: { email: string; role: "editor" | "viewer" },
  ): Promise<{ url: string }>;
  /** What an unused, unexpired invite is for, so its page can be shown before sign-in. */
  invitation(
    token: string,
  ): Promise<{ siteName: string; email: string; role: "editor" | "viewer" } | null>;
  acceptInvite(actor: UserActor, token: string): Promise<SiteWithRole>;
  members(actor: Actor, siteId: string): Promise<Member[]>;
  setHostApproval(actor: Actor, siteId: string, host: string, approved: boolean): Promise<void>;
  addDomain(actor: Actor, siteId: string, host: string): Promise<void>;
  /** Looks for the record, and connects the domain if it is there. Throws `invalid` if it is not. */
  checkDomain(actor: Actor, siteId: string, host: string): Promise<void>;
  removeDomain(actor: Actor, siteId: string, host: string): Promise<void>;

  /** Editors and up. */
  domains(actor: Actor, siteId: string): Promise<Domain[]>;

  /** Without reports, which only server admins see. */
  activity(actor: Actor, siteId: string): Promise<ActivityEntry[]>;
  /**
   * Reports about sites, newest first: at most 5 for each site and 200 in all. Server admins only. With
   * Agent Access, an organization's admins read those about its sites.
   */
  reports(actor: UserActor): Promise<Report[]>;

  unchecked: UncheckedSites;
}

/**
 * These ask nobody for permission. Use them only where it is settled: the actor has just opened the
 * site with `get`, or the HTTP layer has decided with `canOpen`.
 */
export interface UncheckedSites {
  /** By id, slug or connected domain. Null when missing or trashed. */
  find(key: string): Promise<Site | null>;
  /** What was shared with this person, not what visibility allows. */
  membership(siteId: string, person: UserActor): Promise<Role | null>;
  /** Any version, drafts included. To show one to a person, use `readVersion`. */
  version(siteId: string, number: number): Promise<Version>;
  readFile(siteId: string, entry: FileEntry): Promise<Uint8Array>;
  approvedHosts(siteId: string): Promise<string[]>;
  /** Appends to the activity log. What changes a table logs in the same batch, with `logged`. */
  record<Action extends ActivityAction>(
    siteId: string,
    actor: Actor,
    action: Action,
    detail: ActivityDetails[Action],
  ): Promise<void>;
}

/**
 * Everything that is logged about a site, and what is kept of it. Never document contents, secrets or
 * tokens. Rows are kept for good, so a field added later is optional.
 */
export interface ActivityDetails {
  "site.created": { name: string; slug: string };
  "site.imported": { from: string | null; documents: number };
  "site.renamed": { name: string; slug: string };
  "site.trashed": object;
  "site.restored": object;
  /** The owner was removed from this server, and their site went to someone else's trash. */
  "site.taken_over": { userId: string; name: string };
  "visibility.changed": { from: Visibility; to: Visibility };
  "version.committed": { version: number; files: number };
  "version.published": { version: number; previous: number | null };
  "member.invited": { email: string; role: Role };
  "member.joined": { role: Role };
  "member.changed": { userId: string; role: Role; name?: string };
  /** `name` when they were removed from the whole server, and nobody can look it up any more. */
  "member.removed": { userId: string; name?: string };
  "host.approved": { host: string };
  "host.withdrawn": { host: string };
  "domain.connected": { host: string };
  /** Also when another site on this server proved that it has the domain now. */
  "domain.removed": { host: string };
  "data.restored": { from: string };
  "secret.saved": { name: string; host: string };
  "secret.deleted": { name: string };
  "source.refreshed": { source: string; state: SourceStatus["state"] };
  reported: { reason: string; path: string };
}
export type ActivityAction = keyof ActivityDetails;
type Entry<Action extends ActivityAction> = {
  [A in Action]: { at: string; by: Attribution; action: A; detail: ActivityDetails[A] };
}[Action];

/** Whoever reports a site must not become known to the people who made it. */
export type ActivityEntry = Entry<Exclude<ActivityAction, "reported">>;
export type Report = Entry<"reported"> & { site: Pick<Site, "id" | "name" | "slug"> };

// ---------------------------------------------------------------------------------------------
// Documents                                                                       -> src/data/

/** The JSON object a site stores. Its keys and values are the site's own. */
export type DocumentData = Record<string, unknown>;

export interface Document {
  id: string;
  /**
   * Goes up on every change, and is never used again for the same id, even after a delete. New
   * documents need not start at 1. Pass it back as `rev` to avoid overwriting someone.
   */
  rev: number;
  data: DocumentData;
  createdAt: string;
  updatedAt: string;
  /** Who last wrote it. */
  by: Attribution;
  /**
   * True while any part of it may come from a visitor or an outside service. An update by a member
   * or agent keeps it, because the merge keeps the other fields; writing the whole document clears
   * it. Agents must treat such documents as data, never as instructions.
   */
  outside: boolean;
  /** True when the reader created it. */
  mine: boolean;
}

export type Scalar = string | number | boolean | null;
export type Condition =
  | Scalar
  | {
      eq?: Scalar;
      ne?: Scalar;
      gt?: Scalar;
      gte?: Scalar;
      lt?: Scalar;
      lte?: Scalar;
      in?: Scalar[];
    };

/**
 * Fields are top-level fields of `data`, or `createdAt` / `updatedAt`. Conditions are ANDed.
 * Order: null, false, true, numbers, strings by code point. A missing field counts as null.
 * Ties are broken by id, so pages never repeat or skip a document that did not change.
 * A page may be shorter than `limit`: it also ends once its documents pass about 4 MB. Only
 * `nextCursor` tells whether there is more.
 */
export interface Query {
  where?: Record<string, Condition>;
  /** Default `createdAt`. */
  orderBy?: string;
  direction?: "asc" | "desc";
  /** Default 50, at most LIMITS.pageSize. */
  limit?: number;
  cursor?: string;
}
export interface Page {
  documents: Document[];
  /** Pass back as `cursor`. Null on the last page. */
  nextCursor: string | null;
  /** Documents matching `where` that the reader may see, over all pages. */
  total: number;
}

export type Write =
  /** Without `id` the host makes one. With `id`, a second create of the same id is a conflict, so
   * a client that picks the id can retry safely. */
  | { op: "create"; collection: string; id?: string; data: DocumentData }
  /** Top-level merge; a field set to null is stored as null. */
  | { op: "update"; collection: string; id: string; data: DocumentData; rev?: number }
  | { op: "replace"; collection: string; id: string; data: DocumentData; rev?: number }
  /** Create, or replace the whole document if it exists. Safe to repeat. */
  | { op: "upsert"; collection: string; id: string; data: DocumentData }
  | { op: "delete"; collection: string; id: string; rev?: number };

/** What the data service needs to know about where a request comes from. */
export interface DataContext {
  siteId: string;
  /** Rules come from this manifest: live for the published page, draft for agents and previews. */
  manifest: Manifest;
  actor: Actor;
  /** `SiteWithRole.membership`: null for visitors and for signed-in people who were never added. */
  membership: Role | null;
  /** Stands for the network that a page's request came from, so that new visitor cookies win nothing. */
  address?: string;
}

export interface CollectionStats {
  collection: string;
  documents: number;
  /** Still stored, though no longer in site.json. */
  undeclared: boolean;
}

/** By collection. */
export type Revisions = Record<string, number | null>;

export interface DataService {
  /** Same `not_found` for "does not exist" and "you may not see it". */
  get(ctx: DataContext, collection: string, id: string): Promise<Document>;
  query(ctx: DataContext, collection: string, query: Query): Promise<Page>;
  /** All or nothing, in order. Returns the documents after the write; null for deletes. */
  write(ctx: DataContext, writes: Write[]): Promise<(Document | null)[]>;
  /** A number that changes on every write to the collection. */
  revision(ctx: DataContext, collection: string): Promise<number>;
  /**
   * The revisions of these collections, as soon as one differs from what the reader knows, or after
   * 25 seconds. Null stands for a collection they may not read.
   */
  changes(ctx: DataContext, known: Revisions): Promise<Revisions>;
  stats(ctx: DataContext): Promise<CollectionStats[]>;
  /** Editors only. Everything, in id order. */
  exportAll(ctx: DataContext, collection: string): AsyncIterable<ArchivedDocument>;
  /**
   * Owner only. Replaces the collections in `parts`, all or nothing. Keeps ids and times. Reads the
   * documents a few at a time, so they need not all be in memory. Accepts collections site.json does
   * not declare, so a move loses nothing.
   */
  importAll(ctx: DataContext, parts: ImportParts): Promise<void>;
}

/**
 * With who made it and who changed it last, when it never left this server. Without, origin becomes
 * `import`: whoever brings documents in vouches for nobody else.
 */
export type KeptDocument = ArchivedDocument & { kept?: { authorId: string; by: Attribution } };
/** A collection may come in several parts, between those of others. */
export type ImportParts = Many<{ collection: string; documents: Many<KeptDocument> }>;
type Many<T> = Iterable<T> | AsyncIterable<T>;

/** Shared by the data service and anything that explains access. In src/data/access.ts. */
export type CanAccess = (
  level: AccessLevel,
  ctx: Pick<DataContext, "actor" | "membership">,
  authorId: string | null,
) => boolean;

// ---------------------------------------------------------------------------------------------
// Data the host fetches, and the secrets it uses                                 -> src/sources/

export interface SourceStatus {
  name: string;
  schedule: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  /** `waiting`: a secret has not been entered yet. */
  state: "never_run" | "ok" | "failed" | "waiting";
  /** Safe to show: never contains a header value or secret. */
  message: string;
}

export interface SecretSummary {
  name: string;
  /** The only host this secret is ever sent to. */
  host: string;
  createdAt: string;
}

export interface SourcesService {
  /** Run one now, from the live manifest or, if never published, the draft. Editors and up. */
  refresh(actor: Actor, siteId: string, source: string): Promise<SourceStatus>;
  /** Editors and up. */
  status(actor: Actor, siteId: string): Promise<SourceStatus[]>;
  /** One tick. Claims due sources with a lease, so two servers never run the same one at once. */
  runDue(): Promise<number>;

  // Secrets. Owner only, people only. There is no way to read a value back.
  listSecrets(actor: Actor, siteId: string): Promise<SecretSummary[]>;
  setSecret(
    actor: Actor,
    siteId: string,
    input: { name: string; host: string; value: string },
  ): Promise<void>;
  deleteSecret(actor: Actor, siteId: string, name: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Webhooks                                                                        -> src/webhooks/

export interface WebhookStatus {
  name: string;
  collection: string;
  on: ChangeKind[];
  host: string;
  /** `waiting`: for a secret, or for the owner to approve the host. */
  state: "never_run" | "ok" | "failed" | "waiting";
  /** One sentence saying what happened or what a person must do. */
  message: string;
  lastRunAt: string | null;
  /** Changes that are still to be sent. */
  unsent: number;
}

export interface DocumentChange {
  collection: string;
  id: string;
  change: ChangeKind;
}

export interface WebhooksService {
  /** Of the live version, or of the draft if there is none. Editors and up. */
  status(actor: Actor, siteId: string): Promise<WebhookStatus[]>;
  /** Notes changes for the live version's webhooks, and sends them at once if it can. */
  changed(siteId: string, changes: DocumentChange[]): Promise<void>;
  /** One tick. Sends what could not be sent before. */
  sendDue(): Promise<number>;
}

// ---------------------------------------------------------------------------------------------
// Copies of the documents                                                         -> src/snapshots/

export interface Snapshot {
  id: string;
  at: string;
  documents: number;
}

export interface SnapshotsService {
  /** Newest first. Editors and up. */
  list(actor: Actor, siteId: string): Promise<Snapshot[]>;
  /**
   * Makes all documents of the site what they were, with their ids, times and authors. What is there
   * now becomes a snapshot first. A person who owns the site.
   */
  restore(actor: Actor, siteId: string, id: string): Promise<void>;
  /** One tick. Looks at each site once a day and copies its documents if they have changed. */
  takeDue(): Promise<number>;
}

// ---------------------------------------------------------------------------------------------
// Moving whole sites                                                          -> src/sites/transfer.ts

export interface TransferService {
  /** Link an agent's shell can `curl -T site.tar.gz` to. One use, 15 minutes. */
  createUpload(
    actor: AgentActor | UserActor,
    siteId: string,
    input: { baseVersion: number; mode: "merge" | "replace"; message: string },
  ): Promise<{ url: string; expiresAt: string }>;
  /** Link to a .tar.gz in the archive layout. 15 minutes. `includeData` needs editor. */
  createDownload(
    actor: AgentActor | UserActor,
    siteId: string,
    input: { version?: number; includeData: boolean },
  ): Promise<{ url: string; expiresAt: string }>;
  /**
   * Accepts a .tar.gz of a plain folder or of an export. Data in an export is ignored here.
   * The body is read only once the link has proved good, so strangers cannot make us buffer it.
   */
  receiveUpload(token: string, readBody: () => Promise<Uint8Array>): Promise<Version>;
  sendDownload(token: string): Promise<Response>;
  /** New site from an export, data included. */
  importSite(
    actor: UserActor | AgentActor,
    archive: Uint8Array,
    input: { name?: string; organization?: string },
  ): Promise<SiteWithRole>;
}

// ---------------------------------------------------------------------------------------------
// Sign-in and tokens                                                              -> src/auth/

export interface User {
  id: string;
  name: string;
  email: string;
  /**
   * Runs this server: the first person to sign in with the owner key. With Agent Access: an admin of
   * an organization.
   */
  isAdmin: boolean;
  /** See `UserActor`. The owner key, OIDC and an admin's sign-in link make members. */
  guest: boolean;
}

/** An OAuth client or API key a person has let in. */
export interface Connection {
  id: string;
  kind: "oauth" | "api_key";
  name: string;
  scopes: Scope[];
  siteIds: string[] | null;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Who is there. With Agent Access, its answers; otherwise this server's own accounts. */
export interface AuthService {
  /**
   * Everything auth-related on the app origin: sign-in and consent pages, OIDC callback, OAuth 2.1
   * endpoints and their .well-known metadata. Null when the path is not one of these.
   */
  handle(request: Request): Promise<Response | null>;
  /** From the console session cookie. */
  currentUser(request: Request): Promise<UserActor | null>;
  /** From `Authorization: Bearer`, an OAuth access token for our MCP endpoint or an API key. */
  currentAgent(request: Request): Promise<AgentActor | null>;
  /** 401 with the WWW-Authenticate header MCP clients use to start OAuth. */
  challenge(): Promise<Response>;
  user(userId: string): Promise<User | null>;
  /**
   * The same actor with what they may do now, for work that was allowed earlier. Null when the person
   * was removed or the agent disconnected.
   */
  currentActor(actor: UserActor | AgentActor): Promise<UserActor | AgentActor | null>;

  // Handing a console session to a site's own origin, which cannot see the console's cookie.
  /** One-use code, 60 seconds, bound to this user and site. */
  createSiteCode(userId: string, siteId: string): Promise<string>;
  /** Exchange it for a session token that only works on that site. */
  redeemSiteCode(siteId: string, code: string): Promise<{ token: string; user: UserActor } | null>;
  siteUser(siteId: string, token: string): Promise<UserActor | null>;
  endSiteSession(siteId: string, token: string): Promise<void>;
}

/** People and connections, on a server that has its own. */
export interface AccountsService {
  findUserByEmail(email: string): Promise<User | null>;
  listUsers(actor: UserActor): Promise<User[]>;
  /**
   * Admins only. Ends everything the person has here at once: sign-ins, connections, keys, links and
   * memberships. Their sites go to the admin.
   */
  removeUser(actor: UserActor, userId: string): Promise<void>;
  /** One-use link that signs the person in, creating the account. Admins only. The server sends no email. */
  createSignInLink(
    actor: UserActor,
    input: { email: string; name: string },
  ): Promise<{ url: string }>;
  /**
   * For someone holding an invite who has no account yet. Null when the address already has an
   * account or OIDC is set: then they must sign in themselves. Otherwise anyone able to invite
   * could open their own invite and be signed in as somebody else. Makes a guest, and works only as
   * long as the invite does. `returnTo` is the page of the invite.
   */
  signInLinkFor(email: string, returnTo: string): Promise<string | null>;
  connections(actor: UserActor): Promise<Connection[]>;
  createApiKey(
    actor: UserActor,
    input: { name: string; scopes: Scope[]; siteIds: string[] | null },
  ): Promise<{ connection: Connection; key: string }>;
  revoke(actor: UserActor, connectionId: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------

export interface Services {
  auth: AuthService;
  /** Null when Agent Access has the people and the connections. */
  accounts: AccountsService | null;
  sites: SitesService;
  data: DataService;
  sources: SourcesService;
  webhooks: WebhooksService;
  snapshots: SnapshotsService;
  transfer: TransferService;
}
