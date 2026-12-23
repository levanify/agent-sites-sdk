/**
 * Whom to count a request against. Targets set the header to one address they vouch for, overwriting
 * what the caller sent; requests without one share a count.
 */
export const networkOf = (request: Request) =>
  network(request.headers.get("x-forwarded-for") || "unknown");

/** One IPv6 customer holds at least a /64 and can use a new address for every request. */
function network(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.toLowerCase().split("%")[0]?.split("::") ?? [];
  const before = head ? head.split(":") : [];
  const after = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - before.length - after.length);
  const groups = [...before, ...Array<string>(zeros).fill("0"), ...after];
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}
