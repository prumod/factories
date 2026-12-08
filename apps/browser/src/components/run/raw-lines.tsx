export function RawLines({ text }: { text: string }) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return (
    <ol
      aria-label="Stored lines"
      className="max-h-[36rem] list-decimal overflow-auto rounded-md border bg-muted/40 py-2 pr-3 pl-12 font-mono text-xs marker:text-muted-foreground"
    >
      {lines.map((line, i) => (
        <li key={i} className="break-all whitespace-pre-wrap">
          {line}
        </li>
      ))}
    </ol>
  );
}
