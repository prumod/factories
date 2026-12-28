export { Fragment, jsx, jsx as jsxs, jsx as jsxDEV } from "./template.js";

type Tag = { children?: unknown };

export namespace JSX {
  export type Element = string;
  export interface ElementChildrenAttribute {
    children: unknown;
  }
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
