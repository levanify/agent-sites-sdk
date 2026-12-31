import { LIMITS, type Source } from "@agent-sites/format";
import { Cron } from "croner";

type Schedule = Pick<Source, "schedule" | "timezone">;

/** The first run after `after`, or null when the source has no schedule. */
export function nextRun({ schedule, timezone }: Schedule, after: Date): Date | null {
  return schedule ? new Cron(schedule, options(timezone)).nextRun(after) : null;
}

// Croner reads an empty time zone as the server's own, which would differ between hosts.
const options = (timezone: string) => ({ timezone: timezone || "UTC", mode: "5-part" }) as const;

/** Says why a schedule cannot be used, or null when it is fine. Checked when site.json is committed. */
export function scheduleProblem({ schedule, timezone }: Schedule): string | null {
  if (schedule === undefined) return null;
  // Croner also accepts "@daily" and single dates, which other hosts may not.
  if (schedule.trim().split(/\s+/).length !== 5)
    return `schedule "${schedule}" must have five fields: minute, hour, day, month, weekday. For example "0 9 * * *".`;
  if (!Cron.validate("0 0 * * *", options(timezone)).valid)
    return `timezone "${timezone}" is not known. Use a name such as "Asia/Singapore" or "UTC".`;
  const check = Cron.validate(schedule, options(timezone));
  if (!check.valid) return `schedule "${schedule}" is not valid cron: ${check.message}`;

  // A fixed start and UTC, so that the answer never depends on the day it is asked or on clock changes.
  const runs = new Cron(schedule, options("UTC")).nextRuns(50, new Date("2026-01-01T00:00:00Z"));
  if (runs.length === 0) return `schedule "${schedule}" never runs. Check the day and month.`;
  for (let i = 1; i < runs.length; i++) {
    const minutes = (Number(runs[i]) - Number(runs[i - 1])) / 60_000;
    if (minutes < LIMITS.sourceMinIntervalMinutes)
      return `schedule "${schedule}" has two runs ${minutes} minute(s) apart. Leave at least ${LIMITS.sourceMinIntervalMinutes} minutes between runs, for example "*/${LIMITS.sourceMinIntervalMinutes} * * * *".`;
  }
  return null;
}
