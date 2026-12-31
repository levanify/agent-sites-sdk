/** What every version must satisfy, whether it comes from a commit or from an archive. */
import {
  LIMITS,
  MANIFEST_PATH,
  type Manifest,
  parseManifest,
  pathProblem,
} from "@agent-sites/format";
import { Result } from "effect";
import { refuse, type SiteError } from "../errors.ts";
import { scheduleProblem } from "../sources/schedule.ts";

const MESSAGE_LENGTH = 1_000;

type Checked = Result.Result<void, SiteError>;
const problem = (...said: Parameters<typeof refuse>): Checked => Result.fail(refuse(...said));

export const checkMessage = (message: string): Checked =>
  message.length > MESSAGE_LENGTH
    ? problem("limit", `Keep the message under ${MESSAGE_LENGTH} characters.`)
    : Result.void;

/** A site must also fit in a folder on any disk, including ones that ignore case. */
export function checkFiles(files: Map<string, { size: number }>): Checked {
  if (files.size > LIMITS.filesPerSite)
    return problem(
      "limit",
      `The site would have ${files.size} files; at most ${LIMITS.filesPerSite} are allowed.`,
    );
  let bytes = 0;
  const seen = new Map<string, string>();
  for (const [path, { size }] of files) {
    const wrong = pathProblem(path);
    if (wrong) return problem("invalid", `The path "${path}" ${wrong}.`);
    const limit = path === MANIFEST_PATH ? LIMITS.manifestBytes : LIMITS.fileBytes;
    if (size > limit)
      return problem("limit", `"${path}" is ${size} bytes; it can have at most ${limit}.`);
    bytes += size;
    const key = path.normalize("NFC").toLowerCase();
    const other = seen.get(key);
    if (other !== undefined)
      return problem(
        "invalid",
        `"${other}" and "${path}" are the same file on many computers. Keep one of them.`,
      );
    seen.set(key, path);
  }
  for (const [key, path] of seen)
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      const folder = seen.get(key.slice(0, slash));
      if (folder !== undefined)
        return problem(
          "invalid",
          `"${folder}" is a file, so it cannot also be the folder of "${path}". Rename one of them.`,
        );
    }
  if (bytes > LIMITS.siteBytes)
    return problem(
      "limit",
      `The site's files would be ${bytes} bytes; at most ${LIMITS.siteBytes} are allowed.`,
    );
  if (!files.has(MANIFEST_PATH))
    return problem(
      "invalid",
      `A site needs a ${MANIFEST_PATH} at its root. The smallest one is {"format": 1, "name": "My site"}.`,
    );
  return Result.void;
}

const scheduleProblems = (manifest: Manifest): string[] =>
  Object.entries(manifest.sources).flatMap(([name, source]) => {
    const wrong = scheduleProblem(source);
    return wrong ? [`${MANIFEST_PATH} at sources.${name}: ${wrong}`] : [];
  });

export function readManifest(text: string): Result.Result<Manifest, SiteError> {
  const result = parseManifest(text);
  const problems = result.ok ? scheduleProblems(result.manifest) : result.problems;
  if (!result.ok || problems.length)
    return Result.fail(refuse("invalid", problems.join("\n"), { problems }));
  return Result.succeed(result.manifest);
}
