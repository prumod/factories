/**
 * Runs inside the page (page.evaluate): measures colour contrast of what is on screen, blending
 * every translucent colour over what is really behind it. Self-contained, so Playwright can serialise it.
 */
export interface Finding {
  kind: "text" | "edge" | "icon" | "focus";
  need: number;
  ratio: number;
  what: string;
  fg: string;
  bg: string;
}

export function measureStatic(mode = "rest"): Array<Finding> {
  // WCAG 1.4.3 and 1.4.11 limits.
  const TEXT = 4.5;
  const LARGE_TEXT = 3;
  const NON_TEXT = 3;
  type Rgb = [number, number, number];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;

  /** Any CSS colour as sRGB with alpha: drawn over black and over white, which tells them apart. */
  const parse = (css: string): { rgb: Rgb; a: number } => {
    const over = (base: string) => {
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data;
    };
    const k = over("#000");
    const w = over("#fff");
    const a = Math.min(1, Math.max(0, 1 - (w[1]! - k[1]!) / 255));
    if (a === 0) return { rgb: [0, 0, 0], a: 0 };
    return { rgb: [k[0]! / a, k[1]! / a, k[2]! / a], a };
  };
  const mix = (under: Rgb, c: { rgb: Rgb; a: number }, extra = 1): Rgb => {
    const a = c.a * extra;
    return [0, 1, 2].map((i) => under[i]! * (1 - a) + c.rgb[i]! * a) as Rgb;
  };
  const lum = (c: Rgb) => {
    const [r, g, b] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }) as Rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: Rgb, b: Rgb) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const hex = (c: Rgb) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

  // Parents and roots cross open shadow roots, so a component's shadow DOM is measured like the page.
  const parentOf = (e: Element): Element | null => e.parentElement ?? (e.getRootNode() as ShadowRoot).host ?? null;
  const chainOf = (el: Element) => {
    const chain: Array<Element> = [];
    for (let e: Element | null = el; e; e = parentOf(e)) chain.unshift(e);
    return chain;
  };
  const roots: Array<Document | ShadowRoot> = [document];
  for (let i = 0; i < roots.length; i++)
    for (const el of roots[i]!.querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = (selector: string) => roots.flatMap((r) => [...r.querySelectorAll(selector)]);
  const closest = (el: Element, selector: string) =>
    chainOf(el)
      .reverse()
      .find((e) => e.matches(selector)) ?? null;
  const opacityAt = (chain: Array<Element>) => {
    const out: Array<number> = [];
    let cum = 1;
    for (const e of chain) {
      cum *= Number(getComputedStyle(e).opacity);
      out.push(cum);
    }
    return out;
  };

  /** What shows behind `el`'s own content: its ancestors' fills, itself included when `self`. Stripes count at their worst. */
  const backdrop = (el: Element, self: boolean): Array<Rgb> => {
    const chain = chainOf(el);
    const cum = opacityAt(chain);
    let variants: Array<Rgb> = [[18, 18, 18]];
    chain.forEach((e, i) => {
      if (e === el && !self) return;
      const cs = getComputedStyle(e);
      const fill = parse(cs.backgroundColor);
      variants = variants.map((v) => mix(v, fill, cum[i]));
      if (cs.backgroundImage.includes("repeating-linear-gradient")) {
        const stripe = parse(cs.color);
        variants = [...variants, ...variants.map((v) => mix(v, stripe, 0.18))];
      }
    });
    return variants;
  };
  const worst = (fg: Rgb, bgs: Array<Rgb>) => bgs.map((bg) => ({ r: ratio(fg, bg), bg })).sort((a, b) => a.r - b.r)[0]!;

  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  // Inactive components are exempt from WCAG 1.4.3 and 1.4.11.
  const inactive = (el: Element) => !!closest(el, '[aria-disabled="true"], :disabled');
  const describe = (el: Element) => {
    const name = el.getAttribute("aria-label") ?? el.textContent?.trim().replaceAll(/\s+/g, " ").slice(0, 40) ?? "";
    const slot = el.getAttribute("data-slot");
    return `<${el.tagName.toLowerCase()}${slot ? ` data-slot=${slot}` : ""}> ${JSON.stringify(name)}`;
  };

  const findings: Array<Finding> = [];
  const seen = new Set<string>();
  const push = (f: Finding) => {
    const key = `${f.kind}|${f.what}|${f.fg}|${f.bg}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(f);
  };

  const texts = roots.flatMap((r) => {
    const walker = document.createTreeWalker(r === document ? document.body : r, NodeFilter.SHOW_TEXT);
    const found: Array<Text> = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) found.push(n as Text);
    return found;
  });
  for (const n of texts) {
    const el = n.parentElement;
    if (
      !el ||
      !(n.textContent ?? "").trim() ||
      ["SCRIPT", "STYLE", "OPTION"].includes(el.tagName) ||
      !visible(el) ||
      inactive(el)
    )
      continue;
    const cs = getComputedStyle(el);
    const cum = opacityAt(chainOf(el)).at(-1)!;
    const size = Number.parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    const need = large ? LARGE_TEXT : TEXT;
    const color = parse(cs.color);
    const bgs = backdrop(el, true);
    const bad = bgs.map((bg) => ({ r: ratio(mix(bg, color, cum), bg), bg })).sort((a, b) => a.r - b.r)[0]!;
    if (bad.r < need)
      push({ kind: "text", need, ratio: bad.r, what: describe(el), fg: hex(mix(bad.bg, color, cum)), bg: hex(bad.bg) });
  }

  for (const svg of all("svg")) {
    if (!visible(svg) || inactive(svg)) continue;
    const cs = getComputedStyle(svg);
    const cum = opacityAt(chainOf(svg)).at(-1)!;
    const color = parse(cs.color);
    const bgs = backdrop(svg, false);
    const r = bgs.map((bg) => ({ r: ratio(mix(bg, color, cum), bg), bg })).sort((a, b) => a.r - b.r)[0]!;
    if (r.r < NON_TEXT)
      push({
        kind: "icon",
        need: NON_TEXT,
        ratio: r.r,
        what: describe(parentOf(svg)!),
        fg: hex(mix(r.bg, color, cum)),
        bg: hex(r.bg),
      });
  }

  // A control's edge or fill must stand out from what surrounds it; one that has neither is known by its label.
  for (const el of all(
    'button, select, input, textarea, [role="tab"], [data-slot="button"], [data-slot="tree-label"], a[aria-current]',
  )) {
    if (!visible(el) || inactive(el) || closest(el, "[aria-hidden=true]")) continue;
    const cs = getComputedStyle(el);
    const surround = backdrop(el, false);
    const cum = opacityAt(chainOf(el)).at(-1)!;
    const edges: Array<{ c: { rgb: Rgb; a: number }; kind: string }> = [];
    for (const side of ["Top", "Right", "Bottom", "Left"] as const) {
      if (
        Number.parseFloat(cs.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0 &&
        cs.getPropertyValue(`border-${side.toLowerCase()}-style`) !== "none"
      ) {
        edges.push({ c: parse(cs.getPropertyValue(`border-${side.toLowerCase()}-color`)), kind: "border" });
      }
    }
    // A pointer's hover fill only helps; it is no state a person needs in order to tell controls apart.
    if (mode === "rest") edges.push({ c: parse(cs.backgroundColor), kind: "fill" });
    const drawn = edges.filter((e) => e.c.a * cum > 0.02);
    if (drawn.length === 0) continue;
    const best = Math.max(...drawn.map((e) => worst(mix(surround[0]!, e.c, cum), surround).r));
    if (best < NON_TEXT) {
      const e = drawn[0]!;
      push({
        kind: "edge",
        need: NON_TEXT,
        ratio: best,
        what: describe(el),
        fg: hex(mix(surround[0]!, e.c, cum)),
        bg: hex(surround[0]!),
      });
    }
  }
  return findings;
}

/** The focus indicator of document.activeElement against what surrounds it. */
export function measureFocus(): Finding | null {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const parse = (css: string) => {
    const over = (base: string) => {
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data;
    };
    const k = over("#000");
    const w = over("#fff");
    const a = Math.min(1, Math.max(0, 1 - (w[1]! - k[1]!) / 255));
    return { rgb: a === 0 ? [0, 0, 0] : [k[0]! / a, k[1]! / a, k[2]! / a], a };
  };
  const lum = (c: Array<number>) => {
    const [r, g, b] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: Array<number>, b: Array<number>) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const hex = (c: Array<number>) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  const under = (e: Element | null): Array<number> => {
    const chain: Array<Element> = [];
    for (let x = e; x; x = x.parentElement) chain.unshift(x);
    let acc = [18, 18, 18];
    for (const x of chain) {
      const f = parse(getComputedStyle(x).backgroundColor);
      acc = acc.map((v, i) => v * (1 - f.a) + f.rgb[i]! * f.a);
    }
    return acc;
  };
  const cs = getComputedStyle(el);
  const name = el.getAttribute("aria-label") ?? el.textContent?.trim().replaceAll(/\s+/g, " ").slice(0, 40) ?? "";
  const what = `<${el.tagName.toLowerCase()}${el.getAttribute("data-slot") ? ` data-slot=${el.getAttribute("data-slot")}` : ""}> ${JSON.stringify(name)}`;
  const surround = under(el.parentElement);
  const outline = cs.outlineStyle !== "none" && Number.parseFloat(cs.outlineWidth) > 0 ? parse(cs.outlineColor) : null;
  const shadow = /^(rgba?\([^)]*\)|color\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\))\s/.exec(cs.boxShadow);
  const ring = outline ?? (shadow ? parse(shadow[1]!) : null);
  if (!ring || ring.a === 0)
    return { kind: "focus", need: 3, ratio: 1, what: `${what} (no focus indicator)`, fg: "none", bg: hex(surround) };
  const shown = surround.map((v, i) => v * (1 - ring.a) + ring.rgb[i]! * ring.a);
  const r = ratio(shown, surround);
  return r < 3 ? { kind: "focus", need: 3, ratio: r, what, fg: hex(shown), bg: hex(surround) } : null;
}
