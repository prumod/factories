import { storedLines } from "@/lib/transcript";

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
