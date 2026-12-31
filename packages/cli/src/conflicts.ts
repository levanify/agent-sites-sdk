/** What to say when a colleague was first. */
import { type CliError, failure } from "./errors.ts";

/** Which version of a site a folder has. */
interface Taken {
  slug: string;
  version: number;
}

export function explainConflict(
  folder: string,
  link: Taken,
  changed: string[],
  { details }: CliError,
) {
  const other = `${folder.replace(/\/+$/, "")}-latest`;
  const now = details.currentVersion ? `version ${details.currentVersion}` : "a newer version";
  return failure(
    "conflict",
    `Someone saved ${now} of ${link.slug} after you took version ${link.version}. Nothing was sent and nothing is lost.
To put your work on top of theirs:
  1. agent-sites pull ${link.slug} ${other}
  2. Redo your changes in ${other}. You changed: ${changed.join(", ")}
  3. agent-sites push ${other}`,
    { ...details, baseVersion: link.version, changed },
  );
}

/** For a folder that has nothing of its own to lose. */
export const explainOlder = (folder: string, { slug, version }: Taken, newest: number) =>
  failure(
    "conflict",
    `Someone saved version ${newest} of ${slug} after you took version ${version}. Nothing was published.
To publish the newest version:
  1. agent-sites pull ${slug} ${folder}
  2. agent-sites push ${folder} --publish`,
    { currentVersion: newest, baseVersion: version },
  );
