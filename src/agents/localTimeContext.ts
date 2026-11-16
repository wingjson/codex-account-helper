/** Build the system-local time context; instant is the UTC reference; returns the runtime's timezone and local date; invalid dates propagate RangeError. */
export function localTimeContext(instant: Date = new Date()): string {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, calendar: "gregory", numberingSystem: "latn",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
  }).formatToParts(instant).map(part => [part.type, part.value]));
  const date = `${parts["year"]}-${parts["month"]}-${parts["day"]}`;
  return "<local_time_context>\n"
    + `Default user time zone: ${timezone}; respect any explicit user request for another zone.\n`
    + `Current user-local date: ${date}.\n`
    + `Current user-local time: ${date}T${parts["hour"]}:${parts["minute"]}:${parts["second"]} ${parts["timeZoneName"]}.\n`
    + `Reference UTC instant: ${instant.toISOString()}\n`
    + "Use this user-local context for relative dates. Harness-generated host dates may use another zone. Obtain a fresh current time when needed later.\n"
    + "</local_time_context>";
}
