import { find } from "../search.ts";

/**
 * Whether `text`, a message or a response as JSON, contains one of the secrets, as it is or in an
 * encoding that servers commonly use when they repeat a request: any letter case, URL-encoded,
 * inside JSON strings, or base64. This catches hosts that do it by accident. A host that splits or
 * encrypts the secret on purpose cannot be caught, and it has the secret anyway.
 */
export function containsSecret(text: string, secrets: string[]): boolean {
  if (secrets.length === 0) return false;
  const decoded = text.replace(/\\u([0-9a-f]{4})/gi, fromHex).replace(/%([0-9a-f]{2})/gi, fromHex);
  const asWritten = plain(text);
  const fromUrl = spaced(plain(decoded));
  const base64 = decoded
    .replace(/\\[rn]|\\/g, "")
    .replaceAll("-", "+")
    .replaceAll("_", "/");
  return secrets.some(
    (secret) =>
      contains(asWritten, plain(secret)) ||
      contains(fromUrl, spaced(plain(secret))) ||
      base64Forms(secret).some((form) => contains(base64, form)),
  );
}

const contains = (text: string, wanted: string) => find(text, wanted, 1).length > 0;

const fromHex = (_: string, hex: string) => String.fromCharCode(Number.parseInt(hex, 16));

/** Without backslashes, text escaped for JSON once, twice or not at all reads the same. */
const plain = (text: string) =>
  text
    .replace(/\\u([0-9a-f]{4})/gi, fromHex)
    .replaceAll("\\", "")
    .toLowerCase();

/** Forms write a space as "+". */
const spaced = (text: string) => text.replaceAll("+", " ");

/**
 * The base64 characters that depend on the secret alone, for each place it can start in a group of
 * three bytes. "user:secret" in base64 does not contain the base64 of "secret".
 */
const base64Forms = (secret: string) =>
  [0, 1, 2].map((before) =>
    btoa("\0".repeat(before) + secret).slice(
      Math.ceil((before * 8) / 6),
      Math.floor(((before + secret.length) * 8) / 6),
    ),
  );
