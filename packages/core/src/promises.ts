/** The services with promises, over ports with promises. */
import type { People as Client } from "@agent-access/client";
import {
  Clock,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  type Context as Services_,
  Stream,
} from "effect";
import * as contracts from "./contracts.ts";
import { dataLayer, purgeSiteData as purgeSite } from "./data/index.ts";
import { limitStrangers as limit, withinLimits as within } from "./data/limits.ts";
import { MIGRATIONS, migrate as migrateSteps, type Schema } from "./db/schema.ts";
import { GuardFailed } from "./db/sql.ts";
import { attempt } from "./errors.ts";
import { createApp } from "./http/index.ts";
import { hashToken as hash, hashBytes as hashOf } from "./ids.ts";
import { logs } from "./log.ts";
import { People } from "./people.ts";
import { servicesLayer } from "./platform.ts";
import {
  Blobs as BlobsService,
  Control,
  NoAnswer,
  Outbound as OutboundService,
  Settings,
  type Config as Settled,
  SiteData,
  type SqlResult,
  type Sql as SqlService,
  type Statement,
} from "./ports.ts";
import { sessionsLayer } from "./sessions.ts";
import { isPublic as isPublicTo, SiteAccess } from "./sites/access.ts";
import { makeActivity } from "./sites/activity.ts";
import { openArchive as openTar } from "./sites/archive.ts";
import { sitesLayer } from "./sites/index.ts";
import { transferLayer } from "./sites/transfer.ts";
import { Trash } from "./sites/trash.ts";
import { Versions } from "./sites/versions.ts";
import { sourcesLayer } from "./sources/index.ts";
import { mapRows as mapToRows } from "./sources/map.ts";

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
    People.from(context.people ?? ({} as Client)),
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

/** One service, with the others as they are in `context` when they are called. */
function one<Id, S extends object>(
  tag: Services_.Key<Id, S>,
  layer: Layer.Layer<Id, never, Supplied | contracts.Services>,
  context: Context,
): Promised<S> {
  const run: Runs = (effect) => runtime.runPromise(effect);
  const others = Layer.mergeAll(
    Layer.succeed(
      contracts.Sites,
      late(
        () => context.services.sites,
        (effect) => run(effect),
      ),
    ),
    Layer.succeed(
      contracts.Data,
      late(
        () => context.services.data,
        (effect) => run(effect),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(
    layer.pipe(Layer.provideMerge(Layer.merge(others, supplied(context)))) as Layer.Layer<Id>,
  );
  return promised(runtime.runSync(Effect.service(tag)), run);
}

export const createSources = (context: Context) =>
  one(contracts.Sources, sourcesLayer as never, context);
export const createData = (context: Context) => one(contracts.Data, dataLayer as never, context);
export const createSessions = (context: Context) =>
  one(contracts.Sessions, sessionsLayer as never, context);

export function createPlatform(ports: Ports, config: Config, people: Client) {
  const given = supplied({ ports, config, people });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      // Tests put their own data service in place of this one.
      Layer.provide(
        Layer.merge(sourcesLayer, transferLayer),
        Layer.succeed(
          contracts.Data,
          late(
            () => services.data,
            (effect) => run(effect),
          ),
        ),
      ),
      sessionsLayer,
      dataLayer,
    ).pipe(
      Layer.provideMerge(sitesLayer),
      Layer.provideMerge(Trash.layer),
      Layer.provideMerge(Versions.layer),
      Layer.provideMerge(SiteAccess.layer),
      Layer.provideMerge(given),
    ),
  );
  const run: Runs = (effect) => runtime.runPromise(effect);
  const of = <Id, S extends object>(tag: Services_.Key<Id, S>) =>
    promised(runtime.runSync(Effect.service(tag as never) as Effect.Effect<S>), run);
  const services: Services = {
    sites: of(contracts.Sites),
    data: of(contracts.Data),
    sources: of(contracts.Sources),
    transfer: of(contracts.Transfer),
    sessions: of(contracts.Sessions),
  };
  const app = createApp({ ports, config, people, services });
  return {
    services,
    fetch: async (request: Request) => app.fetch(request),
    tick: async () => {
      await Promise.all([
        services.sources.runDue(),
        runtime.runPromise(Effect.flatMap(Trash, ({ purgeTrash: purge }) => purge)),
      ]);
    },
  };
}
export type Platform = ReturnType<typeof createPlatform>;

export const purgeTrash = (context: Context): Promise<number> =>
  Effect.runPromise(
    Effect.flatMap(Trash, ({ purgeTrash: purge }) => purge).pipe(
      Effect.provide(Layer.provideMerge(servicesLayer, supplied(context))),
    ),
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
  Effect.runPromise(
    Effect.flatMap(Trash, (trash) => trash.moveToTrash(actor, siteId)).pipe(
      Effect.provide(Layer.provideMerge(servicesLayer, supplied(context))),
    ),
  );

export const isPublic = (people: Client, site: contracts.Site) =>
  Effect.runPromise(
    isPublicTo({ roleOf: (item, by) => attempt(() => people.roleOf(item, by)) }, site),
  );

export const mapRows = (...input: Parameters<typeof mapToRows>) =>
  Effect.runPromise(mapToRows(...input));

export const all = async <Row>(db: Sql, statement: Statement): Promise<Row[]> =>
  ((await db.batch([statement]))[0] as SqlResult<Row>).rows;
export const first = async <Row>(db: Sql, statement: Statement): Promise<Row | null> =>
  (await all<Row>(db, statement))[0] ?? null;
