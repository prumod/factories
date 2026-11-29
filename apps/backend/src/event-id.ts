/**
 * Event ids. An event's id is a UUID v5 of its business key (run, kind, subject), so recording the same fact twice
 * writes one row. The uuid package is not a dependency: RFC 4122 section 4.3 is a SHA-1 of the namespace bytes and
 * the name, with the version and variant bits set.
 */
import { createHash } from "node:crypto";

/** The fixed namespace of every event id. Changing it changes every id: never change it. */
export const EVENTS_NAMESPACE = "5e1f2b7c-3a64-4d0e-9c58-7b9d1f0a62e4";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuidV5(name: string, namespace: string): string {
  if (!UUID.test(namespace)) throw new Error(`not a UUID: ${namespace}`);
  const digest = createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(name, "utf8")
    .digest();
  const bytes = digest.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The id of the event that records `subject` of `kind` for `runId`. The JSON array keeps one part from sliding into the next. */
export function eventId(runId: string, kind: string, subject: string): string {
  return uuidV5(JSON.stringify([runId, kind, subject]), EVENTS_NAMESPACE);
}
