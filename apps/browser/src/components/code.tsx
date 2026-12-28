import { useEffect, useState } from "react";
import { createHighlighterCore } from "shiki/core";
import type { HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages } from "shiki/langs";
import type { BundledLanguage } from "shiki/langs";

import { cn } from "@/lib/utils";

function isBundledLanguage(ext: string): ext is BundledLanguage {
  return Object.hasOwn(bundledLanguages, ext);
}

function language(path: string): BundledLanguage | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return isBundledLanguage(ext) ? ext : null;
}

const THEME = "github-dark-default";
// One highlighter on the JavaScript regex engine (no WebAssembly); each grammar loads when a file first needs it.
let highlighter: Promise<HighlighterCore> | null = null;

async function highlight(code: string, lang: BundledLanguage): Promise<string> {
  highlighter ??= createHighlighterCore({
    themes: [import("shiki/themes/github-dark-default.mjs")],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  const instance = await highlighter;
  if (!instance.getLoadedLanguages().includes(lang)) await instance.loadLanguage(bundledLanguages[lang]);
  return instance.codeToHtml(code, { lang, theme: THEME });
}

interface Highlighted {
  path: string;
  code: string;
  html: string;
}

export function Code({ path, code, className }: { path: string; code: string; className?: string }) {
  const [highlighted, setHighlighted] = useState<Highlighted | null>(null);
  useEffect(() => {
    const lang = language(path);
    if (!lang) return;
    let live = true;
    // Shiki escapes the code: its output holds no markup from the file.
    highlight(code, lang)
      .then((markup) => {
        if (live) setHighlighted({ path, code, html: markup });
      })
      // The file stays readable as plain text when its grammar does not load.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [path, code]);
  const html = highlighted && highlighted.path === path && highlighted.code === code ? highlighted.html : null;
  const box = cn("overflow-auto rounded-md border p-3 font-mono text-xs [&_pre]:bg-transparent!", className);
  return html ? (
    <div className={box} dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <pre className={cn(box, "bg-muted/40 whitespace-pre-wrap")}>{code}</pre>
  );
}
