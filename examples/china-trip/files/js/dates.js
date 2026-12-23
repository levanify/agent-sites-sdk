/** Dates are plain "2027-04-08" strings. They are formatted in UTC so no time zone can shift a day. */
const format = (options) => {
  const formatter = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
  return (date) => formatter.format(new Date(`${date}T00:00:00Z`));
};
export const longDate = format({ weekday: "long", day: "numeric", month: "long" });
export const shortDate = format({ weekday: "short", day: "numeric", month: "short" });
export const weekday = format({ weekday: "short" });
export const dayOfMonth = format({ day: "numeric" });

/** Today where the trip is, whatever the phone is set to. */
export const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());

export function savedAt(time) {
  const date = new Date(time);
  const clock = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return clock;
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${clock}`;
}
