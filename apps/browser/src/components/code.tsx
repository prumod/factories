import { useEffect, useState } from "react";
import { createHighlighterCore } from "shiki/core";
import type { HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages } from "shiki/langs";
import type { BundledLanguage } from "shiki/langs";

import { cn } from "@/lib/utils";

function language(path: string): BundledLanguage | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(bundledLanguages, ext) ? (ext as BundledLanguage) : null;
}

const THEME = "github-dark-default";
let highlighter: Promise<HighlighterCore> | null = null;

async function highlight(code: string, lang: BundledLanguage): Promise<string> {
  highlighter ??= createHighlighterCore({
    themes: [import("shiki/themes/github-dark-default.mjs")],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  const h = await highlighter;
  if (!h.getLoadedLanguages().includes(lang)) await h.loadLanguage(bundledLanguages[lang]);
  return h.codeToHtml(code, { lang, theme: THEME });
}

export function Code({ path, code, className }: { path: string; code: string; className?: string }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    const lang = language(path);
    if (!lang) return;
    let live = true;
    highlight(code, lang)
      .then((h) => live && setHtml(h))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [path, code]);
  const box = cn("overflow-auto rounded-md border p-3 font-mono text-xs [&_pre]:bg-transparent!", className);
  return html ? (
    <div className={box} dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <pre className={cn(box, "bg-muted/40 whitespace-pre-wrap")}>{code}</pre>
  );
}
