/** The try panel's Transcript tab: the agent's messages as Markdown and one collapsible row per tool call. */
import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { ChevronRight, CircleX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { bundledLanguages, codeToHtml, type BundledLanguage } from "shiki";
import { Streamdown, type Components } from "streamdown";

import { duration } from "@/lib/format";
import { isObject, repoPath, startsSubagent, storedLines, subagentName, text as str, toolSummary, type Finish, type Message, type ToolCall, type TranscriptEvent } from "@/lib/transcript";
import { cn } from "@/lib/utils";

const firstLine = (s: string) => s.split("\n", 1)[0]!;

/** Streamdown draws bold as a styled span; screen readers should hear it as strong text. */
const MARKDOWN_COMPONENTS: Components = { strong: ({ children }) => <strong className="font-semibold">{children}</strong> };

function Markdown({ text }: { text: string }) {
  return (
    <Streamdown mode="static" parseIncompleteMarkdown={false} components={MARKDOWN_COMPONENTS} className="space-y-3 text-sm leading-relaxed">
      {text}
    </Streamdown>
  );
}

function Pre({ children }: { children: string }) {
  return <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">{children}</pre>;
}

function BashOutput({ call }: { call: ToolCall }) {
  const out = call.result?.output;
  const text = out && (typeof out.stdout === "string" || typeof out.stderr === "string") ? [str(out.stdout), str(out.stderr)].filter(Boolean).join("\n") : (call.result?.text ?? "");
  return (
    <section aria-label={`Output of ${firstLine(str(call.input.command))}`}>
      <Pre>{text || "(no output)"}</Pre>
    </section>
  );
}

interface Replacement {
  old_string: string;
  new_string: string;
  replace_all: boolean;
}

/** An Edit's one replacement, or a MultiEdit's replacements in order. */
function replacements(call: ToolCall): Replacement[] {
  const one = (r: Record<string, unknown>): Replacement => ({ old_string: str(r.old_string), new_string: str(r.new_string), replace_all: r.replace_all === true });
  return Array.isArray(call.input.edits) ? call.input.edits.filter(isObject).map(one) : [one(call.input)];
}

/** The file before and after: the whole file when Claude Code recorded it, else the replaced text alone. */
function editedFile(call: ToolCall): { before: string; after: string } {
  const edits = replacements(call);
  const original = call.result?.output?.originalFile;
  if (typeof original === "string") {
    let after = original;
    for (const e of edits) {
      if (!after.includes(e.old_string)) return { before: edits.map((x) => x.old_string).join("\n"), after: edits.map((x) => x.new_string).join("\n") };
      after = e.replace_all ? after.replaceAll(e.old_string, e.new_string) : after.replace(e.old_string, e.new_string);
    }
    return { before: original, after };
  }
  return { before: edits.map((e) => e.old_string).join("\n"), after: edits.map((e) => e.new_string).join("\n") };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function EditDiff({ call }: { call: ToolCall }) {
  const path = repoPath(str(call.input.file_path));
  const { before, after } = editedFile(call);
  const diff = useMemo(() => parseDiffFromFile({ name: path, contents: before }, { name: path, contents: after }), [path, before, after]);
  const added = diff.hunks.reduce((n, h) => n + h.additionLines, 0);
  const removed = diff.hunks.reduce((n, h) => n + h.deletionLines, 0);
  return (
    <section aria-label={`Changes to ${path}`} className="overflow-hidden rounded-md border">
      <header className="flex items-center gap-3 border-b bg-muted/40 px-3 py-1.5 font-mono text-xs">
        <span className="truncate">{path}</span>
        <span className="text-emerald-300">{plural(added, "addition")}</span>
        <span className="text-red-300">{plural(removed, "deletion")}</span>
      </header>
      <FileDiff fileDiff={diff} disableWorkerPool options={{ theme: "pierre-dark", themeType: "dark", diffStyle: "unified", disableFileHeader: true }} />
    </section>
  );
}

/** What the subagent did, in order, then the report it gave back. */
function SubagentActivity({ call }: { call: ToolCall }) {
  return (
    <div className="space-y-3">
      <div role="group" aria-label={subagentName(call)} className="border-l-2 border-violet-400/40 pl-3">
        {call.activity.length > 0 ? <TranscriptEvents events={call.activity} /> : <p className="text-xs text-muted-foreground">The transcript records nothing the subagent did.</p>}
      </div>
      {call.result && (
        <section aria-label="Report" className="rounded-md border bg-muted/40 p-3">
          <Markdown text={call.result.text} />
        </section>
      )}
    </div>
  );
}

/** Read prefixes each line with its number for the model ("     1\t"); the file itself has none. */
const withoutLineNumbers = (text: string) => text.replace(/^ *\d+(\t|→)/gm, "");

/** The file a Read returned or a Write wrote. */
function fileContents(call: ToolCall): string {
  if (call.name === "Write") return str(call.input.content);
  const file = call.result?.output?.file;
  if (isObject(file) && typeof file.content === "string") return file.content;
  return withoutLineNumbers(call.result?.text ?? "");
}

function language(path: string): BundledLanguage | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext in bundledLanguages ? (ext as BundledLanguage) : null;
}

/** Code highlighted with Shiki once its grammar has loaded; plain text until then, and for unknown languages. */
function Code({ path, code }: { path: string; code: string }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    const lang = language(path);
    if (!lang) return;
    let live = true;
    // Shiki escapes the code: its output holds no markup from the file.
    void codeToHtml(code, { lang, theme: "github-dark-default" }).then((h) => live && setHtml(h));
    return () => {
      live = false;
    };
  }, [path, code]);
  const box = "max-h-96 overflow-auto rounded-md border p-3 font-mono text-xs [&_pre]:bg-transparent!";
  return html ? <div className={box} dangerouslySetInnerHTML={{ __html: html }} /> : <pre className={cn(box, "bg-muted/40 whitespace-pre-wrap")}>{code}</pre>;
}

function FileView({ call }: { call: ToolCall }) {
  const path = repoPath(str(call.input.file_path));
  return (
    <section aria-label={`Contents of ${path}`}>
      {call.result?.isError ? <Pre>{call.result.text}</Pre> : <Code path={path} code={fileContents(call)} />}
    </section>
  );
}

function ToolBody({ call }: { call: ToolCall }) {
  if (startsSubagent(call)) return <SubagentActivity call={call} />;
  if (call.name === "Bash") return <BashOutput call={call} />;
  if (call.name === "Edit" || call.name === "MultiEdit") return <EditDiff call={call} />;
  if (call.name === "Read" || call.name === "Write") return <FileView call={call} />;
  return (
    <div className="space-y-2">
      <Pre>{JSON.stringify(call.input, null, 2)}</Pre>
      {call.result && <Pre>{call.result.text}</Pre>}
    </div>
  );
}

function ToolRow({ call }: { call: ToolCall }) {
  const summary = toolSummary(call);
  const failed = call.result?.isError === true;
  return (
    <Collapsible className={cn("rounded-md border", failed && "border-red-400/50 bg-red-500/10")}>
      <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-md border-0 bg-transparent px-3 py-2 text-left text-sm font-normal hover:bg-accent/50">
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90" />
        {failed && <CircleX aria-hidden className="size-4 shrink-0 text-red-300" />}
        <span className="shrink-0 font-medium">{call.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{summary}</span>
        {failed && <span className="shrink-0 rounded bg-red-500/20 px-1.5 py-0.5 text-xs font-medium text-red-200">failed</span>}
        {call.durationMs !== null && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{duration(call.durationMs)}</span>}
      </CollapsibleTrigger>
      <CollapsiblePanel className="border-t px-3 py-3">
        <ToolBody call={call} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

function MessageItem({ message }: { message: Message }) {
  return (
    <div className="px-1">
      <Markdown text={message.text} />
    </div>
  );
}

/** The closing result line: how Claude Code's run ended. */
function FinishItem({ finish }: { finish: Finish }) {
  const parts = [
    `${finish.isError ? "Ended with an error" : "Finished"}: ${finish.subtype}`,
    finish.turns !== null && `${finish.turns} turn${finish.turns === 1 ? "" : "s"}`,
    finish.durationMs !== null && duration(finish.durationMs),
    finish.costUsd !== null && `$${finish.costUsd.toFixed(2)}`,
  ].filter(Boolean);
  return (
    <section aria-label="Result" className={cn("border-t pt-3 text-xs", finish.isError ? "text-red-300" : "text-muted-foreground")}>
      {parts.join(" · ")}
    </section>
  );
}

export function TranscriptEvents({ events }: { events: TranscriptEvent[] }) {
  return (
    <ol className="space-y-3">
      {events.map((e) => (
        <li key={e.kind === "finish" ? `finish ${e.line}` : `${e.kind} ${e.id}`}>
          {e.kind === "finish" ? <FinishItem finish={e} /> : e.kind === "message" ? <MessageItem message={e} /> : <ToolRow call={e} />}
        </li>
      ))}
    </ol>
  );
}

/** The Raw tab: every stored line as Claude Code wrote it (after redaction), numbered. */
export function RawLines({ text }: { text: string }) {
  return (
    <ol aria-label="Stored lines" className="max-h-[36rem] list-decimal overflow-auto rounded-md border bg-muted/40 py-2 pr-3 pl-12 font-mono text-xs marker:text-muted-foreground">
      {storedLines(text).map((line, i) => (
        // Lines can repeat: their position is their identity.
        <li key={i} className="break-all whitespace-pre-wrap">
          {line}
        </li>
      ))}
    </ol>
  );
}
