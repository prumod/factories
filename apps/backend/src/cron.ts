const FIELDS: ReadonlyArray<readonly [name: string, lo: number, hi: number]> = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
];

const MINUTE_MS = 60_000;

interface ParsedField {
  values: Set<number>;
  star: boolean;
}

type Parsed = { problems: Array<string> } | { fields: Array<ParsedField> };

function parseFieldItem(
  item: string,
  field: string,
  spec: readonly [name: string, lo: number, hi: number],
  values: Set<number>,
): string | null {
  const [name, lo, hi] = spec;
  const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
  if (!match) return `${name} '${field}' is not valid cron syntax`;

  const [, range, stepText] = match;
  const step = stepText === undefined ? 1 : Number(stepText);
  if (step < 1) return `${name} '${field}' has a step below 1`;

  const [from, to] = range === "*" ? [lo, hi] : (range!.split("-").map(Number) as [number, number | undefined]);
  const end = to ?? (stepText === undefined ? from : hi);
  if (range !== "*") {
    if (from < lo || from > hi || end < lo || end > hi) return `${name} '${field}' is outside ${lo}-${hi}`;
    if (end < from) return `${name} '${field}' is a range that runs backwards`;
  }

  for (let value = from; value <= end; value += step) {
    values.add(name === "day of week" && value === 7 ? 0 : value);
  }
  return null;
}

function parse(expr: string): Parsed {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== FIELDS.length) return { problems: [`must have 5 fields, found ${fields.length}`] };
  const problems: Array<string> = [];
  const parsed = fields.map((field, index): ParsedField => {
    const spec = FIELDS[index]!;
    const values = new Set<number>();
    for (const item of field.split(",")) {
      const problem = parseFieldItem(item, field, spec, values);
      if (problem) {
        problems.push(problem);
        break;
      }
    }
    return { values, star: field.startsWith("*") };
  });
  return problems.length > 0 ? { problems } : { fields: parsed };
}

export function cronProblems(expr: string): Array<string> {
  const parsed = parse(expr);
  return "problems" in parsed ? parsed.problems : [];
}

const DESCRIPTORS: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const MINUTES_PER_DAY = 1440;
const EVERY = /^@every (\d+)m$/;

function everyInMinutes(interval: string): string | null {
  const match = /^(\d+)([mh])$/.exec(interval);
  if (!match) return null;
  const minutes = Number(match[1]) * (match[2] === "h" ? 60 : 1);
  return minutes >= 1 && MINUTES_PER_DAY % minutes === 0 ? `@every ${minutes}m` : null;
}

export function expandCron(expr: string): { cron: string } | { problem: string } {
  const text = expr.trim();
  if (!text.startsWith("@")) {
    const [problem] = cronProblems(text);
    return problem === undefined ? { cron: text } : { problem };
  }
  const [name, ...rest] = text.split(/\s+/);
  const descriptor = DESCRIPTORS[name!];
  if (descriptor !== undefined && rest.length === 0) return { cron: descriptor };
  const every = name === "@every" && rest.length === 1 ? everyInMinutes(rest[0]!) : null;
  return every === null ? { problem: "this descriptor is not supported yet" } : { cron: every };
}

export function timezoneProblem(timezone: string): string | null {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return null;
  } catch {
    return `timezone '${timezone}' is not an IANA timezone name`;
  }
}

const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function wallClock(
  instant: Date,
  timezone: string,
): [minute: number, hour: number, dayOfMonth: number, month: number, dayOfWeek: number] {
  let format = formatters.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    formatters.set(timezone, format);
  }
  const parts = format.formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return [
    Number(part("minute")),
    Number(part("hour")),
    Number(part("day")),
    Number(part("month")),
    WEEKDAYS[part("weekday")]!,
  ];
}

const HALF_HOUR_MS = 30 * MINUTE_MS;
const HOUR_MS = 2 * HALF_HOUR_MS;

function repeatsEarlier(t: number, timezone: string): boolean {
  const here = wallClock(new Date(t), timezone).join();
  return [HOUR_MS, HALF_HOUR_MS].some((back) => wallClock(new Date(t - back), timezone).join() === here);
}

function everyFiringsInGrace(minutes: number, now: Date, graceS: number): Array<Date> {
  const newest = Math.floor(now.getTime() / MINUTE_MS);
  const oldest = Math.floor((now.getTime() - graceS * 1000) / MINUTE_MS) + 1;
  return Array.from({ length: Math.max(0, newest - oldest + 1) }, (_, i) => oldest + i)
    .filter((minute) => minute % minutes === 0)
    .map((minute) => new Date(minute * MINUTE_MS));
}

export function firingsInGrace(expr: string, timezone: string, now: Date, graceS: number): Array<Date> {
  const every = EVERY.exec(expr.trim());
  if (every) return everyFiringsInGrace(Number(every[1]), now, graceS);
  const parsed = parse(expr);
  if ("problems" in parsed) throw new Error(`invalid cron '${expr}': ${parsed.problems.join("; ")}`);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parsed.fields as [
    ParsedField,
    ParsedField,
    ParsedField,
    ParsedField,
    ParsedField,
  ];
  const fixedHour = expr.trim().split(/\s+/)[1] !== "*";
  const newest = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  const due: Array<Date> = [];
  for (let t = newest; t > now.getTime() - graceS * 1000; t -= MINUTE_MS) {
    const [mi, h, d, mo, w] = wallClock(new Date(t), timezone);
    const days =
      dayOfMonth.star || dayOfWeek.star
        ? dayOfMonth.values.has(d) && dayOfWeek.values.has(w)
        : dayOfMonth.values.has(d) || dayOfWeek.values.has(w);
    if (!(minute.values.has(mi) && hour.values.has(h) && month.values.has(mo) && days)) continue;
    if (fixedHour && repeatsEarlier(t, timezone)) continue;
    due.push(new Date(t));
  }
  return due.reverse();
}

export function latestFiring(expr: string, timezone: string, now: Date, graceS: number): Date | null {
  const due = firingsInGrace(expr, timezone, now, graceS);
  return due.length > 0 ? due.at(-1)! : null;
}
