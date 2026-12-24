/** What every version must satisfy, whether it comes from a commit or from an archive. */
import {
  LIMITS,
  MANIFEST_PATH,
  type Manifest,
  parseManifest,
  pathProblem,
} from "@agent-sites/format";
import { SiteError } from "../errors.ts";
import { scheduleProblem } from "../sources/schedule.ts";

const MESSAGE_LENGTH = 1_000;

export function checkMessage(message: string): void {
  if (message.length > MESSAGE_LENGTH)
    throw new SiteError("limit", `Keep the message under ${MESSAGE_LENGTH} characters.`);
}

/** A site must also fit in a folder on any disk, including ones that ignore case. */
export function checkFiles(files: Map<string, { size: number }>): void {
  if (files.size > LIMITS.filesPerSite)
    throw new SiteError(
      "limit",
      `The site would have ${files.size} files; at most ${LIMITS.filesPerSite} are allowed.`,
    );
  let bytes = 0;
  const seen = new Map<string, string>();
  for (const [path, { size }] of files) {
    const problem = pathProblem(path);
    if (problem) throw new SiteError("invalid", `The path "${path}" ${problem}.`);
    const limit = path === MANIFEST_PATH ? LIMITS.manifestBytes : LIMITS.fileBytes;
    if (size > limit)
      throw new SiteError("limit", `"${path}" is ${size} bytes; it can have at most ${limit}.`);
    bytes += size;
    const key = path.normalize("NFC").toLowerCase();
    const other = seen.get(key);
    if (other !== undefined)
      throw new SiteError(
        "invalid",
        `"${other}" and "${path}" are the same file on many computers. Keep one of them.`,
      );
    seen.set(key, path);
  }
  for (const [key, path] of seen)
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      const folder = seen.get(key.slice(0, slash));
      if (folder !== undefined)
        throw new SiteError(
          "invalid",
          `"${folder}" is a file, so it cannot also be the folder of "${path}". Rename one of them.`,
        );
    }
  if (bytes > LIMITS.siteBytes)
    throw new SiteError(
      "limit",
      `The site's files would be ${bytes} bytes; at most ${LIMITS.siteBytes} are allowed.`,
    );
  if (!files.has(MANIFEST_PATH))
    throw new SiteError(
      "invalid",
      `A site needs a ${MANIFEST_PATH} at its root. The smallest one is {"format": 1, "name": "My site"}.`,
    );
}

const scheduleProblems = (manifest: Manifest): string[] =>
  Object.entries(manifest.sources).flatMap(([name, source]) => {
    const problem = scheduleProblem(source);
    return problem ? [`${MANIFEST_PATH} at sources.${name}: ${problem}`] : [];
  });

export function readManifest(text: string): Manifest {
  const result = parseManifest(text);
  const problems = result.ok ? scheduleProblems(result.manifest) : result.problems;
  if (!result.ok || problems.length)
    throw new SiteError("invalid", problems.join("\n"), { problems });
  return result.manifest;
}
