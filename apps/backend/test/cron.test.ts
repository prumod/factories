/** Level 1: the cron expressions of `schedule` triggers: what they accept and when they fire. */
import { describe, expect, test } from "vitest";

import { cronProblems, expandCron, firingsInGrace, latestFiring, timezoneProblem } from "../src/cron.js";

const at = (iso: string) => new Date(iso);
const GRACE = 900;

describe("firingsInGrace: every firing inside the grace window, oldest first", () => {
  test("a frequent cron lists each firing still in the window, and no older one", () => {
    expect(firingsInGrace("*/5 * * * *", "UTC", at("2026-11-25T09:14:10Z"), GRACE)).toEqual([
      at("2026-11-25T09:00:00Z"),
      at("2026-11-25T09:05:00Z"),
      at("2026-11-25T09:10:00Z"),
    ]);
  });

  test("a firing exactly one grace window old is dropped", () => {
    expect(firingsInGrace("*/5 * * * *", "UTC", at("2026-11-25T09:15:00Z"), GRACE)).toEqual([
      at("2026-11-25T09:05:00Z"),
      at("2026-11-25T09:10:00Z"),
      at("2026-11-25T09:15:00Z"),
    ]);
  });

  test("no firing in the window is an empty list", () => {
    expect(firingsInGrace("0 9 * * *", "UTC", at("2026-11-25T09:20:00Z"), GRACE)).toEqual([]);
  });
});

describe("a fall-back repeats a local time: a fixed hour fires once, at its first occurrence", () => {
  // New York's clocks go back at 06:00Z on 2026-11-01: 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
  test("30 1 * * * fires once on the fall-back day, and once on the normal days either side", () => {
    expect(firingsInGrace("30 1 * * *", "America/New_York", at("2026-11-02T07:00:00Z"), 3 * 24 * 3600)).toEqual([
      at("2026-10-31T05:30:00Z"),
      at("2026-11-01T05:30:00Z"),
      at("2026-11-02T06:30:00Z"),
    ]);
  });

  test("the repeated 01:30 is not due, and the first 01:30 is", () => {
    expect(latestFiring("30 1 * * *", "America/New_York", at("2026-11-01T05:35:00Z"), GRACE)).toEqual(
      at("2026-11-01T05:30:00Z"),
    );
    expect(latestFiring("30 1 * * *", "America/New_York", at("2026-11-01T06:35:00Z"), GRACE)).toBeNull();
  });

  // Lord Howe's clocks go back by 30 minutes at 02:00 LDT on 2026-04-05 (14:00Z): 01:30 happens at 14:30Z and again at 15:00Z.
  test("a fall-back that repeats the time by 30 minutes fires once, at its first occurrence", () => {
    expect(firingsInGrace("30 1 * * *", "Australia/Lord_Howe", at("2026-04-04T15:10:00Z"), 3600)).toEqual([
      at("2026-04-04T14:30:00Z"),
    ]);
    expect(latestFiring("30 1 * * *", "Australia/Lord_Howe", at("2026-04-04T15:00:00Z"), GRACE)).toBeNull();
  });

  test("an hour field of * fires in each repeated hour, as it always has", () => {
    expect(firingsInGrace("30 * * * *", "America/New_York", at("2026-11-01T06:40:00Z"), 3 * 3600)).toEqual([
      at("2026-11-01T04:30:00Z"),
      at("2026-11-01T05:30:00Z"),
      at("2026-11-01T06:30:00Z"),
    ]);
  });
});

describe("a spring-forward skips a local time: a fixed hour does not fire on that day", () => {
  // Lisbon's clocks go forward at 01:00Z on 2026-03-29: local 01:00 becomes 02:00, so 01:30 does not happen that day.
  test("30 1 * * * fires on the days either side of the skip, and not on the skipped day", () => {
    expect(firingsInGrace("30 1 * * *", "Europe/Lisbon", at("2026-03-30T12:00:00Z"), 3 * 24 * 3600)).toEqual([
      at("2026-03-28T01:30:00Z"),
      at("2026-03-30T00:30:00Z"),
    ]);
  });
});

describe("latestFiring: the newest firing inside the grace window", () => {
  test("a daily cron fires at its minute and is still due until the grace window ends", () => {
    expect(latestFiring("0 9 * * *", "UTC", at("2026-11-25T09:00:30Z"), GRACE)).toEqual(at("2026-11-25T09:00:00Z"));
    expect(latestFiring("0 9 * * *", "UTC", at("2026-11-25T09:10:00Z"), GRACE)).toEqual(at("2026-11-25T09:00:00Z"));
  });

  test("a firing older than the grace window is missed, and nothing fires before the first one", () => {
    expect(latestFiring("0 9 * * *", "UTC", at("2026-11-25T09:20:00Z"), GRACE)).toBeNull();
    expect(latestFiring("0 9 * * *", "UTC", at("2026-11-25T08:59:59Z"), GRACE)).toBeNull();
  });

  test("a frequent cron answers with its newest firing, never an older one", () => {
    expect(latestFiring("*/5 * * * *", "UTC", at("2026-11-25T09:13:10Z"), GRACE)).toEqual(at("2026-11-25T09:10:00Z"));
  });

  test("lists, ranges and steps", () => {
    expect(latestFiring("0,30 8-10 * * *", "UTC", at("2026-11-25T10:31:00Z"), GRACE)).toEqual(
      at("2026-11-25T10:30:00Z"),
    );
    expect(latestFiring("0,30 8-10 * * *", "UTC", at("2026-11-25T11:00:00Z"), GRACE)).toBeNull();
    expect(latestFiring("10-50/20 * * * *", "UTC", at("2026-11-25T09:31:00Z"), GRACE)).toEqual(
      at("2026-11-25T09:30:00Z"),
    );
    expect(latestFiring("10-50/20 * * * *", "UTC", at("2026-11-25T09:26:00Z"), GRACE)).toBeNull();
  });

  test("weekdays: 2026-11-25 is a Wednesday, and both 0 and 7 are Sunday", () => {
    expect(latestFiring("0 9 * * 1-5", "UTC", at("2026-11-25T09:01:00Z"), GRACE)).not.toBeNull();
    expect(latestFiring("0 9 * * 0,6", "UTC", at("2026-11-25T09:01:00Z"), GRACE)).toBeNull();
    expect(latestFiring("0 9 * * 0", "UTC", at("2026-11-29T09:01:00Z"), GRACE)).not.toBeNull();
    expect(latestFiring("0 9 * * 7", "UTC", at("2026-11-29T09:01:00Z"), GRACE)).not.toBeNull();
  });

  test("a day of month and a day of week that are both set fire on either, as cron does", () => {
    // 2026-11-13 is a Friday, 2026-11-20 is a Friday, 2026-11-25 is neither the 13th nor a Friday.
    expect(latestFiring("0 0 13 * 5", "UTC", at("2026-11-13T00:01:00Z"), GRACE)).not.toBeNull();
    expect(latestFiring("0 0 13 * 5", "UTC", at("2026-11-20T00:01:00Z"), GRACE)).not.toBeNull();
    expect(latestFiring("0 0 13 * 5", "UTC", at("2026-11-25T00:01:00Z"), GRACE)).toBeNull();
    // With a star on one side only the other side counts.
    expect(latestFiring("0 0 13 * *", "UTC", at("2026-11-20T00:01:00Z"), GRACE)).toBeNull();
  });

  test("a timezone moves the firing: 09:00 in New York is 14:00 UTC in winter and 13:00 UTC in summer", () => {
    expect(latestFiring("0 9 * * *", "America/New_York", at("2026-11-25T14:01:00Z"), GRACE)).toEqual(
      at("2026-11-25T14:00:00Z"),
    );
    expect(latestFiring("0 9 * * *", "America/New_York", at("2026-11-25T13:01:00Z"), GRACE)).toBeNull();
    expect(latestFiring("0 9 * * *", "America/New_York", at("2026-07-15T13:01:00Z"), GRACE)).toEqual(
      at("2026-07-15T13:00:00Z"),
    );
  });
});

describe("cronProblems and timezoneProblem", () => {
  test("a valid expression has no problem", () => {
    expect(cronProblems("*/15 8-18 * 1,6 1-5")).toEqual([]);
  });

  test("the wrong number of fields, bad syntax, out-of-range values and backwards ranges are problems", () => {
    expect(cronProblems("* * * *")).toEqual(["must have 5 fields, found 4"]);
    expect(cronProblems("61 * * * *")).toEqual(["minute '61' is outside 0-59"]);
    expect(cronProblems("* * * * MON")).toEqual(["day of week 'MON' is not valid cron syntax"]);
    expect(cronProblems("30-10 * * * *")).toEqual(["minute '30-10' is a range that runs backwards"]);
    expect(cronProblems("*/0 * * * *")).toEqual(["minute '*/0' has a step below 1"]);
  });

  test("a timezone is an IANA name the runtime knows", () => {
    expect(timezoneProblem("Europe/Lisbon")).toBeNull();
    expect(timezoneProblem("UTC")).toBeNull();
    expect(timezoneProblem("Mars/Olympus")).toMatch(/Mars\/Olympus/);
  });
});

/** The expression `expandCron` gives for a schedule that is valid. */
function cronOf(expr: string): string {
  const expanded = expandCron(expr);
  if (!("cron" in expanded)) throw new Error(`'${expr}' is not a valid schedule: ${expanded.problem}`);
  return expanded.cron;
}

describe("@every fires on a UTC grid anchored at the epoch", () => {
  const DAY = 24 * 3600;
  const spacing = (firings: Array<Date>) =>
    firings.slice(1).map((firing, index) => (firing.getTime() - firings[index]!.getTime()) / 3_600_000);

  test.each([
    ["@every 60m", "@every 1h"],
    ["@every 1440m", "@every 24h"],
    ["@every 360m", "@every 6h"],
  ])("%s and %s are the same schedule", (minutes, hours) => {
    const now = at("2026-11-25T12:00:00Z");
    expect(firingsInGrace(cronOf(minutes), "UTC", now, DAY)).toEqual(firingsInGrace(cronOf(hours), "UTC", now, DAY));
    expect(cronOf(minutes)).toBe(cronOf(hours));
  });

  test("an interval that divides the day but not the hour fires on the epoch's grid", () => {
    expect(firingsInGrace(cronOf("@every 90m"), "UTC", at("2026-11-25T04:59:00Z"), 6 * 3600)).toEqual([
      at("2026-11-25T00:00:00Z"),
      at("2026-11-25T01:30:00Z"),
      at("2026-11-25T03:00:00Z"),
      at("2026-11-25T04:30:00Z"),
    ]);
  });

  test.each([
    ["spring forward in New York", "America/New_York", "2026-03-08T23:59:00Z"],
    ["fall back in New York", "America/New_York", "2026-11-01T23:59:00Z"],
    ["spring forward in Lisbon", "Europe/Lisbon", "2026-03-29T23:59:00Z"],
  ])("%s does not make the intervals uneven", (_name, timezone, now) => {
    const firings = firingsInGrace(cronOf("@every 6h"), timezone, at(now), DAY);
    expect(firings).toHaveLength(4);
    expect(spacing(firings)).toEqual([6, 6, 6]);
  });

  test("the timezone does not move the grid", () => {
    const now = at("2026-07-01T12:30:00Z");
    expect(firingsInGrace(cronOf("@every 6h"), "Asia/Kolkata", now, DAY)).toEqual(
      firingsInGrace(cronOf("@every 6h"), "UTC", now, DAY),
    );
  });

  test.each(["@every 7m", "@every 5h", "@every 48h", "@every 0m", "@every 1d", "@every 1h30m", "@every"])(
    "%s is not supported yet",
    (expr) => {
      expect(expandCron(expr)).toEqual({ problem: expect.stringMatching(/not supported yet/) });
    },
  );

  test("calendar cron keeps the trigger's timezone", () => {
    expect(firingsInGrace("0 9 * * *", "America/New_York", at("2026-11-25T14:05:00Z"), GRACE)).toEqual([
      at("2026-11-25T14:00:00Z"),
    ]);
  });
});
