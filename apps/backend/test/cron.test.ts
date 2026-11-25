/** Level 1: the cron expressions of `schedule` triggers: what they accept and when they fire. */
import { describe, expect, test } from "vitest";

import { cronProblems, firingsInGrace, latestFiring, timezoneProblem } from "../src/cron.js";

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
    expect(latestFiring("0,30 8-10 * * *", "UTC", at("2026-11-25T10:31:00Z"), GRACE)).toEqual(at("2026-11-25T10:30:00Z"));
    expect(latestFiring("0,30 8-10 * * *", "UTC", at("2026-11-25T11:00:00Z"), GRACE)).toBeNull();
    expect(latestFiring("10-50/20 * * * *", "UTC", at("2026-11-25T09:31:00Z"), GRACE)).toEqual(at("2026-11-25T09:30:00Z"));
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
    expect(latestFiring("0 9 * * *", "America/New_York", at("2026-11-25T14:01:00Z"), GRACE)).toEqual(at("2026-11-25T14:00:00Z"));
    expect(latestFiring("0 9 * * *", "America/New_York", at("2026-11-25T13:01:00Z"), GRACE)).toBeNull();
    expect(latestFiring("0 9 * * *", "America/New_York", at("2026-07-15T13:01:00Z"), GRACE)).toEqual(at("2026-07-15T13:00:00Z"));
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
