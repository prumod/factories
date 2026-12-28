import type { Context } from "hono";

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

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

export const badRequest = (c: Context, error: string) => c.json({ error }, 400);
