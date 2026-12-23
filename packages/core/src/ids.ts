const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function random(length: number): string {
  let out = "";
  while (out.length < length)
    for (const byte of crypto.getRandomValues(new Uint8Array(length)))
      if (byte < 252 && out.length < length) out += ALPHABET[byte % 36];
  return out;
}

/** `site_k3v9…`: 20 characters of 36, about 103 bits. */
export const newId = (prefix: string) => `${prefix}_${random(20)}`;

/** For links, codes and keys. About 206 bits. */
export const newToken = (prefix: string) => `${prefix}_${random(40)}`;

/** Tokens are stored only as this. */
export async function hashToken(token: string): Promise<string> {
  return hex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
  );
}

export async function hashBytes(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
