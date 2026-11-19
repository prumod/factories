import { numberedLines } from "@/lib/transcript";

export function RawLines({ text }: { text: string }) {
  return (
    <ol aria-label="Stored lines" className="max-h-[36rem] list-decimal overflow-auto rounded-md border bg-muted/40 py-2 pr-3 pl-12 font-mono text-xs marker:text-muted-foreground">
      {numberedLines(text).map((line) => (
        <li key={line.number} className="break-all whitespace-pre-wrap">
          {line.text}
        </li>
      ))}
    </ol>
  );
}
