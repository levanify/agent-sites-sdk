import { type Manifest, parseManifest } from "../src/index.ts";

/** A site.json as a host keeps it, with every default written out. */
export function manifestOf(site: unknown): Manifest {
  const result = parseManifest(JSON.stringify(site));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.manifest;
}
