/**
 * How the hosted service reaches its database: as a login that only owns it, through a pooler in transaction mode such
 * as PgBouncer. Each transaction gets another connection to the server, and what needs the same one again is refused.
 */
import { type AddressInfo, createServer, type Socket } from "node:net";
import pg from "pg";

/** Connections to the server. Fewer than a product has, so that some of its transactions wait. */
const TO_SERVER = 3;
const STARTUP = new Set(["user", "database", "client_encoding", "application_name"]);
const NEEDS_A_SESSION =
  /(?:^|;)\s*(?:set\s+(?!local\b|transaction\b|constraints\b)|listen\b|prepare\b|create\s+(?:local\s+)?temp|discard\b)|\bpg_(?:try_)?advisory_lock(?:_shared)?\b|\bset_config\([^)]*,\s*false\s*\)/i;

/** A message starts with a letter and its length, except the first one of a client. */
function* messages(buffer: Buffer): Generator<Buffer, Buffer> {
  let at = 0;
  while (buffer.length - at >= 5 && buffer.length - at > buffer.readUInt32BE(at + 1)) {
    const end = at + 1 + buffer.readUInt32BE(at + 1);
    yield buffer.subarray(at, end);
    at = end;
  }
  return buffer.subarray(at);
}
const message = (type: string, ...parts: (string | number)[]): Buffer => {
  const body = Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(`${p}\0`) : Buffer.from([p]))),
  );
  const head = Buffer.alloc(5, type);
  head.writeUInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const kind = (m: Buffer): string => String.fromCharCode(m.readUInt8(0));
const IDLE = "I".charCodeAt(0);
/** No password is asked for, and the connection is ready. */
const SIGNED_IN = Buffer.from("R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I");

/** Stands in front of one database. */
export async function pooler(url: string): Promise<{ url: string; close: () => Promise<void> }> {
  const idle: Socket[] = [];
  const waiting: ((server: Socket) => void)[] = [];
  const open = new Set<Socket>();
  let made = 0;
  const give = (server: Socket) => {
    const next = waiting.shift();
    if (next) next(server);
    else idle.push(server);
  };
  /** The one that was used longest ago, so that no two transactions in a row have the same. */
  async function take(): Promise<Socket> {
    if (made < TO_SERVER) {
      made++;
      const client = new pg.Client({ connectionString: url });
      client.on("error", () => {});
      await client.connect();
      const { stream } = (client as unknown as { connection: { stream: Socket } }).connection;
      stream.removeAllListeners("data");
      open.add(stream);
      stream.once("close", () => {
        made--;
        open.delete(stream);
        if (idle.includes(stream)) idle.splice(idle.indexOf(stream), 1);
        const next = waiting.shift();
        if (next)
          void (async () => {
            next(await take());
          })();
      });
      return stream;
    }
    return (
      idle.shift() ??
      new Promise((resolve) => {
        waiting.push(resolve);
      })
    );
  }

  async function serve(client: Socket): Promise<void> {
    let server: Socket | undefined;
    let answers = 0;
    let rest = Buffer.alloc(0);
    const lost = () => client.destroy();
    const fromServer = (chunk: Buffer) => {
      client.write(chunk);
      const all = messages(Buffer.concat([rest, chunk]));
      let m = all.next();
      for (; !m.done; m = all.next()) {
        if (kind(m.value) !== "Z" || --answers > 0 || m.value[5] !== IDLE || !server) continue;
        give(server.off("data", fromServer).off("close", lost));
        server = undefined;
      }
      rest = Buffer.from(m.value);
    };
    client.once("close", () => server?.destroy());

    let sent = Buffer.alloc(0);
    let known = false;
    for await (const chunk of client.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Buffer>) {
      sent = Buffer.concat([sent, chunk]);
      if (!known && sent.length >= 8 && sent.length >= sent.readUInt32BE(0)) {
        const first = sent.subarray(0, sent.readUInt32BE(0));
        sent = sent.subarray(first.length);
        const names = first
          .subarray(8)
          .toString()
          .split("\0")
          .filter((_, i) => i % 2 === 0 && _);
        const strange = names.find((name) => !STARTUP.has(name));
        if (strange) throw new Error(`unsupported startup parameter: ${strange}`);
        known = true;
        client.write(SIGNED_IN);
      }
      if (!known) continue;
      const all = messages(sent);
      let m = all.next();
      for (; !m.done; m = all.next()) {
        const type = kind(m.value);
        if (type === "X") return;
        const [name = "", text = ""] =
          type === "Q"
            ? ["", m.value.toString("utf8", 5)]
            : type === "P"
              ? m.value.toString("utf8", 5).split("\0")
              : ["", ""];
        if (name) throw new Error(`a named prepared statement: ${name}`);
        if (NEEDS_A_SESSION.test(text)) throw new Error(`needs a session: ${text.slice(0, 200)}`);
        if (!server) {
          server = await take();
          if (client.destroyed) {
            server.destroy();
            return;
          }
          server.on("data", fromServer).once("close", lost);
        }
        if (type === "Q" || type === "S") answers++;
        server.write(m.value);
      }
      sent = Buffer.from(m.value);
    }
  }
  const clients = new Set<Socket>();
  const listener = createServer({ noDelay: true }, (client) => {
    clients.add(client);
    client
      .on("error", () => {})
      .once("close", () => {
        clients.delete(client);
      });
    serve(client)
      .catch((e: Error) =>
        client.write(message("E", "SFATAL", "C08P01", `MThe pooler refuses ${e.message}`, 0)),
      )
      .finally(() => client.end());
  });
  await new Promise<void>((resolve) => {
    listener.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: Object.assign(new URL(url), {
      host: `127.0.0.1:${(listener.address() as AddressInfo).port}`,
    }).href,
    close: async () => {
      for (const socket of [...clients, ...open]) socket.destroy();
      await new Promise((resolve) => {
        listener.close(resolve);
      });
    },
  };
}

/** A new database on the server at `admin`, reached as the hosted service does. */
export async function hostedDatabase(
  admin: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const [name, login] = [
    `conformance_${crypto.randomUUID().replaceAll("-", "")}`,
    "agent_sites_test",
  ];
  await run(
    admin,
    // Logins belong to the whole server, and other tests may make this one at the same moment.
    `DO $$ BEGIN CREATE ROLE ${login} LOGIN PASSWORD 'test'; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`,
    `CREATE DATABASE ${name} OWNER ${login}`,
  );
  const through = await pooler(
    Object.assign(new URL(admin), { pathname: `/${name}`, username: login, password: "test" }).href,
  );
  return {
    url: through.url,
    close: async () => {
      await through.close();
      await run(admin, `DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
async function run(url: string, ...statements: string[]): Promise<void> {
  const client = new pg.Client(url);
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}
