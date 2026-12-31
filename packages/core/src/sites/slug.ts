import { Result } from "effect";
import { refuse, type SiteError } from "../errors.ts";
import { newId } from "../ids.ts";

const MAX = 40;
/** Names people would take for the host itself, or that a proxy or mail setup may claim. */
const RESERVED = new Set(
  `about account accounts admin administrator api app apps assets auth billing blog cdn console
  dashboard dev docs download files ftp help host imap internal invites legal localhost login logout
  mail mcp mx news oauth official open pop privacy root sandbox secure security signin signup sites
  smtp sso staging static status support system terms test transfer webmail wpad www`.split(/\s+/),
);

/** Latin letters that Unicode does not split into a base letter and an accent. */
const LETTERS: Record<string, string> = {
  đ: "d",
  ð: "d",
  ł: "l",
  ø: "o",
  ß: "ss",
  æ: "ae",
  œ: "oe",
};

export function checkSlug(slug: string): Result.Result<string, SiteError> {
  if (!/^[a-z0-9](-?[a-z0-9])*$/.test(slug) || slug.length < 3 || slug.length > MAX)
    return Result.fail(
      refuse(
        "invalid",
        `"${slug}" cannot be a site address. Use 3 to ${MAX} lowercase letters, digits and single hyphens, starting and ending with a letter or digit.`,
      ),
    );
  if (RESERVED.has(slug))
    return Result.fail(
      refuse("invalid", `"${slug}" is reserved by this server. Choose another address.`),
    );
  return Result.succeed(slug);
}

/** Addresses to try in turn for a name: the plain one if it is allowed, then ones with a suffix. */
export function* slugsFor(name: string): Generator<string> {
  const base = name
    .toLowerCase()
    .replace(/[đðłøßæœ]/g, (letter) => LETTERS[letter] as string)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX)
    .replace(/^-|-$/g, "");
  if (base.length >= 3 && !RESERVED.has(base)) yield base;
  const stem = base.slice(0, MAX - 7).replace(/-$/, "") || "site";
  for (let attempt = 0; attempt < 5; attempt++) yield `${stem}-${newId("").slice(1, 7)}`;
}
