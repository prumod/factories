import { timingSafeEqual } from "node:crypto";

/**
 * hmac.compare_digest: whether `given` equals `expected`, in constant time for equal lengths;
 * different lengths are unequal. For tokens and OAuth states.
 */
export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}
