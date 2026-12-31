/** What a site holds, in memory. */

/** Path -> content. */
export type Files = Map<string, Uint8Array>;

export interface Archive {
  files: Files;
  /** archive.json. Null when it is not an export; only an export has data. */
  info: Uint8Array | null;
  /** Collection -> documents as JSON Lines. */
  data: Files;
}

/** Files alone. */
export const plain = (files: Files): Archive => ({ files, info: null, data: new Map() });

export const jsonLines = (bytes: Uint8Array | undefined) =>
  new TextDecoder().decode(bytes).split("\n").filter(Boolean);

export const countDocuments = (data: Files) =>
  Object.fromEntries([...data].map(([name, bytes]) => [name, jsonLines(bytes).length]));
export const sum = (counts: Record<string, number>) =>
  Object.values(counts).reduce((total, number) => total + number, 0);
