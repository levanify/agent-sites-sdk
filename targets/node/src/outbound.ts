/**
 * Sends one request from a server that may sit next to private systems. The name is resolved here,
 * every address is checked, and the connection goes to a checked address, so a name that changes
 * its answer between the check and the connection gains nothing.
 */
import { promises as dns, type LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { type Outbound, SiteError } from "@agent-sites/core";

/** IPv4 ranges that are not public, from the IANA special-purpose registry. */
const PRIVATE_IPV4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  // Looks public, but inside Azure it is the platform's own service, reachable from every machine.
  ["168.63.129.16", 32],
];

/** Networks that only have IPv6 reach public IPv4 hosts through this prefix. */
const NAT64 = "64:ff9b::";

const refused = new BlockList();
for (const [network, bits] of PRIVATE_IPV4) {
  refused.addSubnet(network, bits, "ipv4");
  refused.addSubnet(`${NAT64}${network}`, 96 + bits, "ipv6");
}
refused.addSubnet("2001::", 23, "ipv6"); // Teredo and other protocol assignments
refused.addSubnet("2001:db8::", 32, "ipv6"); // documentation
refused.addSubnet("2002::", 16, "ipv6"); // 6to4, which can wrap any IPv4 address
refused.addSubnet("3fff::", 20, "ipv6"); // documentation

/** Everything outside these is loopback, private, link-local, multicast, IPv4-mapped or unassigned. */
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
globalIpv6.addSubnet(NAT64, 96, "ipv6");

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !refused.check(address, "ipv4");
  return version === 6 && globalIpv6.check(address, "ipv6") && !refused.check(address, "ipv6");
}

export function createOutbound(options: { allowPrivateHostsForTests?: string[] } = {}): Outbound {
  return async (request) => {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || !["GET", "POST"].includes(request.method))
      throw new SiteError("upstream", "Only GET and POST to https:// addresses are allowed.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await dns.lookup(host, { all: true });
    if (
      !options.allowPrivateHostsForTests?.includes(host) &&
      !addresses.every(({ address }) => isPublicAddress(address))
    )
      throw new SiteError(
        "upstream",
        `${host} leads to a private or reserved network address, which this server does not connect to.`,
      );
    const body = new Uint8Array(await request.arrayBuffer());
    return send(request, url, host, addresses, body);
  };
}

function send(
  request: Request,
  url: URL,
  host: string,
  addresses: LookupAddress[],
  body: Uint8Array,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("accept-encoding", "gzip, br");
  if (body.length) headers.set("content-length", String(body.length));
  const lookup: LookupFunction = (_host, { all }, callback) => {
    const [first] = addresses as [LookupAddress];
    if (all) callback(null, addresses);
    else callback(null, first.address, first.family);
  };
  return new Promise((resolve, reject) => {
    httpsRequest(
      {
        method: request.method,
        host,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: Object.fromEntries(headers),
        servername: isIP(host) ? "" : host,
        lookup,
        // Never a pooled connection, which might have been opened without the check above.
        agent: false,
        signal: request.signal,
      },
      (message) => {
        try {
          resolve(toResponse(message));
        } catch (error) {
          message.destroy();
          reject(error);
        }
      },
    )
      .on("error", reject)
      .end(body);
  });
}

function toResponse(message: IncomingMessage): Response {
  const headers = new Headers();
  for (const [name, values] of Object.entries(message.headersDistinct))
    for (const value of values ?? []) headers.append(name, value);
  const status = message.statusCode ?? 0;
  if ([204, 205, 304].includes(status)) {
    message.resume();
    return new Response(null, { status, headers });
  }
  return new Response(Readable.toWeb(decoded(message, headers)) as ReadableStream, {
    status,
    headers,
  });
}

/** Undo the content encoding, as `fetch` does. */
function decoded(message: IncomingMessage, headers: Headers): Readable {
  const encoding = headers.get("content-encoding")?.toLowerCase();
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "br"
        ? createBrotliDecompress()
        : encoding === "deflate"
          ? createInflate()
          : null;
  if (!decoder) return message;
  headers.delete("content-encoding");
  headers.delete("content-length");
  // `pipe` alone would leave either side open when the other one fails or is cancelled.
  message.on("error", (error) => decoder.destroy(error));
  decoder.on("close", () => message.destroy());
  return message.pipe(decoder);
}
