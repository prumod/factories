/**
 * The module the compiler imports for every `.tsx` file (`jsxImportSource: "#jsx"`), so templates
 * need no import for JSX itself. The runtime is in template.ts; this file is the entry the compiler expects.
 */

export { Fragment, jsx, jsx as jsxs, jsx as jsxDEV } from "./template.js";

type Tag = { children?: unknown };

export namespace JSX {
  export type Element = string;
  export interface ElementChildrenAttribute {
    children: unknown;
  }
  /** The HTML tags a template may use. An unknown tag is a type error. */
  export interface IntrinsicElements {
    p: Tag;
    h1: Tag;
    h2: Tag;
    h3: Tag;
    h4: Tag;
    h5: Tag;
    h6: Tag;
    ul: Tag;
    ol: Tag;
    li: Tag;
    strong: Tag;
    em: Tag;
    code: Tag;
    a: Tag & { href: string };
  }
}
