import type { DefinitionFile, DefinitionKind } from "@factory/api";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from "@ui-sdk/react/tree";
import type { TreeItemData } from "@ui-sdk/react/tree";
import { ChevronRight, File, Folder } from "lucide-react";

import { Code } from "@/components/code";
import { PageHeader } from "@/components/page-header";
import { api, NotFound, TooLarge } from "@/lib/api";

export const Route = createFileRoute("/_app/factories/$factory/definition")({
  validateSearch: (search: Record<string, unknown>): { file?: string } =>
    typeof search.file === "string" && search.file !== "" ? { file: search.file } : {},
  component: Definition,
});

const KINDS: Array<{ kind: DefinitionKind; label: string }> = [
  { kind: "factory", label: "Factory" },
  { kind: "workers", label: "Workers" },
  { kind: "stages", label: "Stages" },
  { kind: "automations", label: "Automations" },
  { kind: "runners", label: "Runners" },
  { kind: "skills", label: "Skills" },
  { kind: "policies", label: "Policies" },
  { kind: "stakes", label: "Stakes" },
  { kind: "scorers", label: "Scorers" },
  { kind: "benchmarks", label: "Benchmarks" },
  { kind: "webhooks", label: "Webhooks" },
];

const branch = (kind: DefinitionKind) => `kind:${kind}`;

function tree(files: Array<DefinitionFile>): Array<TreeItemData> {
  return KINDS.flatMap(({ kind, label }) => {
    const own = files.filter((f) => f.kind === kind);
    if (own.length === 0) return [];
    return [
      {
        value: branch(kind),
        label,
        children: own.map((f) => ({
          value: f.path,
          label: kind === "factory" ? f.path : f.path.slice(kind.length + 1),
        })),
      },
    ];
  });
}

/** Marks a file whose feature the factory loads but does not run yet; `title` names the feature. */
function NotRunningYet({ feature, className }: { feature: string | undefined; className: string }) {
  if (feature === undefined) return null;
  return (
    <span
      title={feature}
      className={`${className} shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground`}
    >
      not running yet
    </span>
  );
}

function Items({ items, notRunningYet }: { items: Array<TreeItemData>; notRunningYet: ReadonlyMap<string, string> }) {
  return items.map((item) => (
    <TreeItem key={item.value} value={item.value}>
      <TreeItemLabel className="flex items-center gap-1.5 rounded-md border border-transparent px-[5px] py-[3px] text-sm hover:bg-accent/50 data-selected:border-ring data-selected:bg-accent">
        {item.children ? (
          <>
            <TreeItemIndicator className="transition-transform data-expanded:rotate-90">
              <ChevronRight aria-hidden className="size-3.5" />
            </TreeItemIndicator>
            <Folder aria-hidden className="size-4 text-muted-foreground" />
          </>
        ) : (
          <File aria-hidden className="size-4 text-muted-foreground" />
        )}
        <span className="truncate">{item.label}</span>
        <NotRunningYet feature={notRunningYet.get(item.value)} className="ml-auto" />
      </TreeItemLabel>
      {item.children && (
        <TreeGroup className="pl-4">
          <Items items={item.children} notRunningYet={notRunningYet} />
        </TreeGroup>
      )}
    </TreeItem>
  ));
}

function FileView({ path, notRunningYet }: { path: string; notRunningYet: string | undefined }) {
  const { factory } = Route.useParams();
  const { data, error } = useQuery({
    queryKey: ["definition-file", factory, path],
    queryFn: () => api.definitionFile(factory, path),
    refetchInterval: 5000,
    retry: (n, e) => !(e instanceof NotFound || e instanceof TooLarge) && n < 3,
  });
  if (data) {
    return (
      <section aria-label={`Contents of ${data.path}`}>
        <h2 className="mb-2 flex flex-wrap items-center gap-2 font-mono text-sm">
          {data.path}
          <NotRunningYet feature={notRunningYet} className="font-sans" />
        </h2>
        <Code key={data.path} path={data.path} code={data.content} className="max-h-[calc(100dvh-12rem)]" />
      </section>
    );
  }
  if (error instanceof NotFound)
    return <p className="text-sm text-muted-foreground">There is no such file in the definition.</p>;
  if (error instanceof TooLarge) return <p className="text-sm text-muted-foreground">{error.message}</p>;
  if (error) return <p className="text-sm text-muted-foreground">The file could not be loaded. Retrying…</p>;
  return null;
}

function Definition() {
  const { file } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { factory } = Route.useParams();
  const { data } = useQuery({
    queryKey: ["definition", factory],
    queryFn: () => api.definition(factory),
    refetchInterval: 5000,
  });
  const items = data ? tree(data.files) : [];
  const paths = new Set(data?.files.map((f) => f.path));
  const notRunningYet = new Map(
    data?.files.flatMap((f) => (f.notRunningYet === undefined ? [] : [[f.path, f.notRunningYet]])),
  );
  return (
    <>
      <PageHeader factory={factory} title="Definition" />
      <div className="px-6 py-6">
        {data && (
          <dl className="mb-6 flex flex-wrap items-baseline gap-x-6 gap-y-2 text-sm">
            <div className="flex items-baseline gap-3">
              <dt className="text-muted-foreground">Factory version</dt>
              <dd>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{data.version}</code>
              </dd>
            </div>
            {data.folderUrl !== null && (
              <div className="flex min-w-0 items-baseline gap-3">
                <dt className="text-muted-foreground">Folder on GitHub</dt>
                <dd className="min-w-0 break-all">
                  <a
                    href={data.folderUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    {data.folderUrl}
                  </a>
                </dd>
              </div>
            )}
          </dl>
        )}
        <div className="grid grid-cols-[18rem_1fr] gap-6">
          <div>
            {data && (
              <Tree
                aria-label="Definition files"
                items={items}
                defaultExpanded={KINDS.map((k) => branch(k.kind))}
                value={file && paths.has(file) ? file : null}
                onAction={(value) => {
                  if (paths.has(value)) void navigate({ search: { file: value } });
                }}
              >
                <Items items={items} notRunningYet={notRunningYet} />
              </Tree>
            )}
          </div>
          <div className="min-w-0">
            {file ? (
              <FileView path={file} notRunningYet={notRunningYet.get(file)} />
            ) : (
              <p className="text-sm text-muted-foreground">Select a file to read it.</p>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
