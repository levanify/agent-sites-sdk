/** The services and doors with promises, over ports with promises, as the tests call them. */
import type { People as Client } from "@agent-access/client";
import { layerFrom } from "@agent-access/client/effect";
import {
  Clock,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
  type Context as Services_,
  Stream,
} from "effect";
import { handleConsole as consoleDoor } from "../src/console/index.tsx";
import * as contracts from "../src/contracts.ts";
import { dataLayer, purgeSiteData as purgeSite } from "../src/data/index.ts";
import { limitStrangers as limit, withinLimits as within } from "../src/data/limits.ts";
import { MIGRATIONS, migrate as migrateSteps, type Schema } from "../src/db/schema.ts";
import { isSiteError, type SiteError } from "../src/errors.ts";
import { handle } from "../src/http/index.ts";
import { hashToken as hash, hashBytes as hashOf } from "../src/ids.ts";
import { logs } from "../src/log.ts";
import { handleMcp as mcpDoor } from "../src/mcp/index.ts";
import { peopleLayer } from "../src/people.ts";
import { platformLayer, tick } from "../src/platform.ts";
import {
  Blobs as BlobsService,
  Control,
  GuardFailed,
  NoAnswer,
  Outbound as OutboundService,
  Settings,
  type Config as Settled,
  SiteData,
  type SqlResult,
  type Sql as SqlService,
  type Statement,
} from "../src/ports.ts";
import { sessionsLayer } from "../src/sessions.ts";
import { SiteAccess } from "../src/sites/access.ts";
import { makeActivity } from "../src/sites/activity.ts";
import { openArchive as openTar } from "../src/sites/archive.ts";
import { transferLayer } from "../src/sites/transfer.ts";
import { Trash } from "../src/sites/trash.ts";
import { Versions } from "../src/sites/versions.ts";
import { sourcesLayer } from "../src/sources/index.ts";
import { mapRows as mapToRows } from "../src/sources/map.ts";

export interface Sql {
  readonly dialect: SqlService["dialect"];
  batch(statements: Statement[]): Promise<SqlResult[]>;
}
export interface Blobs {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(keys: string[]): Promise<void>;
}
export type Outbound = (request: Request) => Promise<Response>;
export interface Ports {
  control: Sql;
  siteData(siteId: string): Sql;
  blobs: Blobs;
  outbound: Outbound;
  now(): Date;
  defer?(work: Promise<unknown>): void;
}
export interface Config extends Omit<Settled, "masterKey"> {
  masterKey: string;
}

type Given<T> =
  T extends Stream.Stream<infer A, unknown>
    ? AsyncIterable<A> | Iterable<A>
    : T extends Effect.Effect<infer A, unknown>
      ? () => Promise<A>
      : T;
export type Promised<S> = {
  [Name in keyof S]: S[Name] extends (...input: infer Input) => Stream.Stream<infer A, unknown>
    ? (...input: { [Each in keyof Input]: Given<Input[Each]> }) => AsyncIterable<A>
    : S[Name] extends (...input: infer Input) => Effect.Effect<infer A, unknown>
      ? (...input: { [Each in keyof Input]: Given<Input[Each]> }) => Promise<A>
      : Promised<S[Name]>;
};

export type SitesService = Promised<contracts.SitesService>;
export type UncheckedSites = Promised<contracts.UncheckedSites>;
export type DataService = Promised<contracts.DataService>;
export type SourcesService = Promised<contracts.SourcesService>;
export type TransferService = Promised<contracts.TransferService>;
export type SessionsService = Promised<contracts.SiteSessions>;
export interface Services {
  sites: SitesService;
  data: DataService;
  sources: SourcesService;
  transfer: TransferService;
  sessions: SessionsService;
}

export interface Context {
  ports: Ports;
  config: Config;
  people: Client;
  services: Services;
}

/** Waits for a stand-in, which refuses with our errors. Whatever else goes wrong in it is a defect. */
const attempt = <A>(work: () => PromiseLike<A>): Effect.Effect<A, SiteError> =>
  Effect.tryPromise({ try: work, catch: (error) => error }).pipe(
    Effect.catch((error) => (isSiteError(error) ? Effect.fail(error) : Effect.die(error))),
  );

type Runs = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

async function* given(items: AsyncIterable<unknown> | Iterable<unknown>) {
  yield* items;
}
const isIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" &&
  value !== null &&
  (Symbol.asyncIterator in value || Symbol.iterator in value);

const streamOf = (items: AsyncIterable<unknown>) =>
  Stream.catch(
    Stream.fromAsyncIterable(items, (cause) => cause),
    (error) => Stream.fromEffect(attempt(() => Promise.reject(error))),
  );

/** An Effect service as one with promises. */
function promised<S extends object>(service: S, run: Runs): Promised<S> {
  const entries = Object.entries(service).map(([name, method]) => {
    if (typeof method !== "function") return [name, promised(method as object, run)];
    return [
      name,
      (...input: unknown[]) => {
        const answer = method(
          ...input.map((each) => {
            if (name === "importAll" && isIterable(each)) return streamOf(given(each));
            return name === "receiveUpload" && typeof each === "function"
              ? attempt(each as () => Promise<unknown>)
              : each;
          }),
        );
        return Stream.isStream(answer)
          ? Stream.toAsyncIterable(answer as Stream.Stream<unknown>)
          : run(answer);
      },
    ];
  });
  return Object.fromEntries(entries) as Promised<S>;
}

/** The other way round, and it asks for the service at each call: tests put others in its place. */
function late<S extends object>(find: () => Promised<S>, run: Runs): S {
  return new Proxy({} as S, {
    get: (_, name) => {
      if (typeof name !== "string") return undefined;
      const service = () => find() as Record<string, unknown>;
      if (name === "unchecked") return late<object>(() => service()[name] as never, run);
      const call = (input: unknown[]) =>
        (service()[name] as (...input: unknown[]) => unknown)(
          ...input.map((each) =>
            Stream.isStream(each)
              ? Stream.toAsyncIterable(each as Stream.Stream<unknown>)
              : Effect.isEffect(each)
                ? () => run(each as Effect.Effect<unknown>)
                : each,
          ),
        );
      if (name === "exportAll")
        return (...input: unknown[]) =>
          Stream.suspend(() => streamOf(call(input) as AsyncIterable<unknown>));
      return (...input: unknown[]) => attempt(async () => call(input));
    },
  });
}

const lateSql = (find: () => Sql): SqlService => ({
  get dialect() {
    return find().dialect;
  },
  batch: (statements) =>
    Effect.tryPromise({ try: () => find().batch(statements), catch: (error) => error }).pipe(
      Effect.catch((error) =>
        error instanceof GuardFailed ? Effect.fail(error) : Effect.die(error),
      ),
    ),
});

/** The other way round: the driver of a cloud, for tests that wait for promises. */
export const sqlOf = (sql: SqlService): Sql => ({
  dialect: sql.dialect,
  batch: (statements) => Effect.runPromise(sql.batch(statements)),
});
export const blobsOf = (blobs: BlobsService["Service"]): Blobs =>
  promised(blobs, (effect) => Effect.runPromise(effect));

/** What an Effect opened, until `close`. */
export async function open<A, E>(opening: Effect.Effect<A, E, Scope.Scope>) {
  const scope = Scope.makeUnsafe();
  const value = await Effect.runPromise(Scope.provide(opening, scope));
  return { value, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

const settled = (config: Config): Settled => ({
  ...config,
  masterKey: Redacted.make(config.masterKey),
});

const clockOf = (ports: Pick<Ports, "now">) => {
  const system = Effect.runSync(Clock.Clock);
  const at = () => ports.now().getTime();
  return Layer.succeed(Clock.Clock, {
    ...{ sleep: (duration) => system.sleep(duration) },
    ...{ currentTimeMillisUnsafe: at, currentTimeMillis: Effect.sync(at) },
    currentTimeNanosUnsafe: () => BigInt(at()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(at()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => system.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: system.monotonicTimeNanos,
  });
};

const supplied = (context: Omit<Context, "services">) => {
  return Layer.mergeAll(
    logs,
    clockOf({ now: () => context.ports.now() }),
    Layer.succeed(
      Control,
      lateSql(() => context.ports.control),
    ),
    Layer.succeed(SiteData, { of: (siteId) => lateSql(() => context.ports.siteData(siteId)) }),
    Layer.succeed(BlobsService, {
      put: (key, bytes) => Effect.promise(() => context.ports.blobs.put(key, bytes)),
      get: (key) => Effect.promise(() => context.ports.blobs.get(key)),
      delete: (keys) => Effect.promise(() => context.ports.blobs.delete(keys)),
    }),
    Layer.succeed(OutboundService, {
      send: (request) =>
        Effect.catchDefect(
          attempt(() => context.ports.outbound(request)),
          (error) => Effect.fail(new NoAnswer({ code: codeOf(error) })),
        ),
    }),
    Layer.succeed(Settings, settled(context.config ?? { masterKey: "" })),
    // A test gives only the parts that it needs.
    Layer.provideMerge(peopleLayer, layerFrom(context.people ?? ({} as Client))),
  );
};
type Supplied = Layer.Success<ReturnType<typeof supplied>>;

/** The system's name for what went wrong, from the error or what caused it. */
export function codeOf(error: unknown): string | null {
  for (let each = error; each instanceof Error; each = each.cause) {
    const { code } = each as { code?: unknown };
    if (typeof code === "string") return code;
  }
  return null;
}

/** All services as they are in `context` when they are called. */
const others = (context: Context, run: Runs) => {
  const of = <Id, S extends object>(tag: Services_.Key<Id, S>, name: keyof Services) =>
    Layer.succeed(
      tag,
      late(() => context.services[name] as Promised<S>, run),
    );
  return Layer.mergeAll(
    of(contracts.Sites, "sites"),
    of(contracts.Data, "data"),
    of(contracts.Sources, "sources"),
    of(contracts.Transfer, "transfer"),
    of(contracts.Sessions, "sessions"),
  );
};

/** One service, with the others as they are in `context` when they are called. */
function one<Id, S extends object>(
  tag: Services_.Key<Id, S>,
  layer: Layer.Layer<Id, never, Supplied | contracts.Services>,
  context: Context,
): Promised<S> {
  const run: Runs = (effect) => runtime.runPromise(effect);
  const runtime = ManagedRuntime.make(
    layer.pipe(Layer.provide(others(context, run)), Layer.provideMerge(supplied(context))),
  );
  return promised(runtime.runSync(Effect.service(tag)), run);
}

/** The doors over the services as they are in `context` when a request comes. */
function doors(context: Context) {
  const run: Runs = (effect) => runtime.runPromise(effect);
  const runtime = ManagedRuntime.make(
    Trash.layer.pipe(
      Layer.provideMerge(Versions.layer),
      Layer.provideMerge(SiteAccess.layer),
      Layer.provideMerge(Layer.merge(others(context, run), supplied(context))),
    ),
  );
  return runtime;
}
export function createApp(context: Context) {
  const runtime = doors(context);
  return { fetch: (request: Request) => runtime.runPromise(handle(request)) };
}
export const handleMcp = (context: Context, request: Request) =>
  doors(context).runPromise(mcpDoor(request));
export const handleConsole = (context: Context, request: Request) =>
  doors(context).runPromise(consoleDoor(request));

export const createSources = (context: Context) =>
  one(contracts.Sources, sourcesLayer as never, context);
export const createData = (context: Context) => one(contracts.Data, dataLayer as never, context);
export const createTransfer = (context: Context) =>
  one(
    contracts.Transfer,
    transferLayer.pipe(
      Layer.provide(Trash.layer),
      Layer.provide(Versions.layer),
      Layer.provide(SiteAccess.layer),
    ) as never,
    context,
  );
export const createSessions = (context: Context) =>
  one(contracts.Sessions, sessionsLayer as never, context);

export function createPlatform(ports: Ports, config: Config, people: Client) {
  const whole = { ports, config, people };
  const runtime = ManagedRuntime.make(Layer.provideMerge(platformLayer, supplied(whole)));
  const of = <Id extends Layer.Success<typeof platformLayer>, S extends object>(
    tag: Services_.Key<Id, S>,
  ) => promised(runtime.runSync(Effect.service(tag)), (effect) => runtime.runPromise(effect));
  const services: Services = {
    sites: of(contracts.Sites),
    data: of(contracts.Data),
    sources: of(contracts.Sources),
    transfer: of(contracts.Transfer),
    sessions: of(contracts.Sessions),
  };
  return {
    services,
    fetch: createApp({ ...whole, services }).fetch,
    tick: () => runtime.runPromise(tick),
  };
}
export type Platform = ReturnType<typeof createPlatform>;

const inPlatform = <A, E>(
  context: Omit<Context, "services">,
  work: Effect.Effect<A, E, Layer.Success<typeof platformLayer>>,
) => Effect.runPromise(Effect.provide(work, Layer.provideMerge(platformLayer, supplied(context))));

export const purgeTrash = (context: Context): Promise<number> =>
  inPlatform(
    context,
    Effect.flatMap(Trash, ({ purgeTrash: purge }) => purge),
  );

export const createActivity = (context: Context) =>
  promised(
    Effect.runSync(
      makeActivity.pipe(Effect.provide(Layer.provideMerge(SiteAccess.layer, supplied(context)))),
    ),
    (effect) => Effect.runPromise(Effect.provide(effect, supplied(context))),
  );

export const migrate = (db: Sql, schema: Schema, migrations: string[][] = MIGRATIONS[schema]) =>
  Effect.runPromise(
    migrateSteps(
      lateSql(() => db),
      schema,
      migrations,
    ),
  );

export const purgeSiteData = (db: Sql, siteId: string) =>
  Effect.runPromise(
    purgeSite(
      lateSql(() => db),
      siteId,
    ),
  );

export const limitStrangers = (ports: Ports, ctx: contracts.DataContext, add: number) =>
  Effect.runPromise(
    limit(
      lateSql(() => ports.siteData(ctx.siteId)),
      ctx,
      add,
    ).pipe(Effect.provide(clockOf(ports))),
  );

export const withinLimits = (ports: Ports, siteId: string, counts: Parameters<typeof within>[2]) =>
  Effect.runPromise(
    Effect.provide(
      within(
        lateSql(() => ports.siteData(siteId)),
        siteId,
        counts,
      ),
      clockOf(ports),
    ),
  );

export const hashToken = (token: string) => Effect.runPromise(hash(token));

export const hashBytes = (bytes: Uint8Array) => Effect.runPromise(hashOf(bytes));
export const openArchive = (bytes: Uint8Array) => Effect.runPromise(openTar(bytes));

export const moveToTrash = (context: Context, actor: contracts.Actor, siteId: string) =>
  inPlatform(
    context,
    Effect.flatMap(Trash, (trash) => trash.moveToTrash(actor, siteId)),
  );

/** Who may open the pages of a site, as the services decide it. */
export const createAccess = (context: Omit<Context, "services">) =>
  promised(
    Effect.runSync(Effect.provide(SiteAccess, Layer.provide(SiteAccess.layer, supplied(context)))),
    (effect) => Effect.runPromise(Effect.provide(effect, supplied(context))),
  );

export const mapRows = (...input: Parameters<typeof mapToRows>) =>
  Effect.runPromise(mapToRows(...input));

export const all = async <Row>(db: Sql, statement: Statement): Promise<Row[]> =>
  ((await db.batch([statement]))[0] as SqlResult<Row>).rows;
export const first = async <Row>(db: Sql, statement: Statement): Promise<Row | null> =>
  (await all<Row>(db, statement))[0] ?? null;
