/** Parsed JSON, checked where it enters the factory. */
export type Json = Record<string, unknown>;

/** A JSON object: not null, not an array. */
export const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
