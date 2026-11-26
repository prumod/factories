import { describe, expect, test } from "vitest";

import { eventId, uuidV5 } from "../src/event-id.js";

const NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

describe("uuidV5", () => {
  test("matches the RFC 4122 test vector", () => {
    expect(uuidV5("python.org", NAMESPACE_DNS)).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
  });

  test("is stable for one name and differs for another", () => {
    expect(uuidV5("a", NAMESPACE_DNS)).toBe(uuidV5("a", NAMESPACE_DNS));
    expect(uuidV5("a", NAMESPACE_DNS)).not.toBe(uuidV5("b", NAMESPACE_DNS));
  });

  test("sets the version and variant bits", () => {
    expect(uuidV5("x", NAMESPACE_DNS)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("rejects a namespace that is not a UUID", () => {
    expect(() => uuidV5("x", "not-a-uuid")).toThrow();
  });
});

describe("eventId", () => {
  test("derives one id from the business key (run, kind, subject)", () => {
    expect(eventId("run-1", "pushed", "abc")).toBe(eventId("run-1", "pushed", "abc"));
  });

  test("a change in any part of the key changes the id", () => {
    const base = eventId("run-1", "pushed", "abc");
    expect(eventId("run-2", "pushed", "abc")).not.toBe(base);
    expect(eventId("run-1", "pr_opened", "abc")).not.toBe(base);
    expect(eventId("run-1", "pushed", "abd")).not.toBe(base);
  });

  test("a part cannot slide into its neighbour", () => {
    expect(eventId("a", "pushed", "b:c")).not.toBe(eventId("a:pushed", "b", "c"));
    expect(eventId("a", "pushed", "")).not.toBe(eventId("a", "pushed:", ""));
  });

  test("pins the derivation, so an id never changes once events exist", () => {
    // Computed independently with Python: uuid.uuid5(UUID(EVENTS_NAMESPACE), '["run-1","pushed","abc"]').
    expect(eventId("run-1", "pushed", "abc")).toBe("41813945-57ec-5d82-8a43-b9ee971dc523");
  });
});
