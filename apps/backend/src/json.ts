/** Parsed JSON, checked where it enters the factory. */
import type { Context } from "hono";

export type Json = Record<string, unknown>;

/** A JSON object: not null, not an array. */
export const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The request's JSON object body. null when the body is not one; `whenEmpty` when there is no body
 * (pass {} for a body that is optional).
 */
export async function jsonBody(c: Context, whenEmpty: Json | null = null): Promise<Json | null> {
  const text = await c.req.text();
  if (text.trim() === "") return whenEmpty;
  try {
    const body: unknown = JSON.parse(text);
    return isObject(body) ? body : null;
  } catch {
    return null;
  }
}

/** The 400 answer of a request the factory cannot take. */
export const badRequest = (c: Context, error: string) => c.json({ error }, 400);
