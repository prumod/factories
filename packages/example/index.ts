import { greeting } from "./lib/impl.js";

export function greet(name: string): string {
  return greeting(name);
}
