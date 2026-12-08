import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { api } from "@/lib/api";

export const Route = createFileRoute("/_app/factories/$factory/settings")({ component: Settings });

function Field({ term, children }: { term: string; children: ReactNode }) {
  return (
    <li className="border-t py-3 first:border-t-0">
      <dl className="grid grid-cols-[14rem_1fr] gap-4">
        <dt className="text-sm text-muted-foreground">{term}</dt>
        <dd className="min-w-0 text-sm break-words">{children}</dd>
      </dl>
    </li>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = `settings-${title.toLowerCase().replaceAll(" ", "-")}`;
  return (
    <section aria-labelledby={id} className="rounded-lg border bg-card px-5 py-4">
      <h2 id={id} className="mb-1 text-base font-semibold">
        {title}
      </h2>
      <ul>{children}</ul>
    </section>
  );
}

const Mono = ({ children }: { children: ReactNode }) => (
  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{children}</code>
);

const list = (items: Array<string>) =>
  items.length === 0 ? (
    "None"
  ) : (
    <span className="flex flex-wrap gap-2">
      {[...new Set(items)].map((item) => (
        <Mono key={item}>{item}</Mono>
      ))}
    </span>
  );

function minutes(n: number): string {
  if (n % 1440 === 0) return `${n / 1440} d`;
  if (n % 60 === 0) return `${n / 60} h`;
  return `${n} min`;
}

function Settings() {
  const { factory } = Route.useParams();
  const { data } = useQuery({
    queryKey: ["settings", factory],
    queryFn: () => api.settings(factory),
    refetchInterval: 5000,
  });
  return (
    <>
      <PageHeader factory={factory} title="Settings" />
      {data && (
        <div className="mx-auto max-w-4xl space-y-4 px-6 py-6">
          <Section title="Repository">
            <Field term="Target repository">{data.targetRepository}</Field>
            <Field term="Base branch">{data.baseBranch}</Field>
            <Field term="Protected paths">{list(data.protectedPaths)}</Field>
          </Section>
          <Section title="Runs">
            <Field term="Concurrent runs">{data.maxConcurrentRuns}</Field>
            <Field term="Fix attempts">{data.maxFixAttempts}</Field>
            <Field term="Step retries">{data.maxStepRetries}</Field>
            <Field term="Poll interval">{data.pollIntervalSeconds} s</Field>
            <Field term="Wait for CI checks">{data.waitForCiChecks ? "Yes" : "No"}</Field>
          </Section>
          <Section title="Timeouts">
            {Object.entries(data.timeoutsMinutes).map(([state, n]) => (
              <Field key={state} term={state}>
                {minutes(n)}
              </Field>
            ))}
            {Object.entries(data.gateTimeoutsMinutes).map(([gate, n]) => (
              <Field key={`gate:${gate}`} term={`gate:${gate}`}>
                {minutes(n)}
              </Field>
            ))}
          </Section>
          <Section title="Plan approval">
            <Field term="Plan risks that wait for approval">{list(data.planApprovalRisks)}</Field>
          </Section>
          <Section title="Verification">
            <Field term="Test command">{data.testCommand === null ? "None" : <Mono>{data.testCommand}</Mono>}</Field>
          </Section>
          <Section title="Git author">
            <Field term="Name">{data.gitAuthor.name}</Field>
            <Field term="Email">{data.gitAuthor.email}</Field>
          </Section>
          <Section title="Notifications">
            <Field term="Adapter">{data.notifications.adapter}</Field>
            <Field term="Events">{data.notifications.events.join(", ")}</Field>
            <Field term="Webhook">{data.notifications.configured ? "Configured" : "Not configured"}</Field>
          </Section>
          <Section title="GitHub App">
            <Field term="App id">{data.githubAppId ?? "Not configured"}</Field>
            <Field term="Settings page">
              <a
                href={data.githubAppsUrl}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 hover:text-foreground"
              >
                GitHub App settings
              </a>
            </Field>
          </Section>
          <Section title="Sign-in">
            <Field term="Allowed login">{data.allowedLogin}</Field>
          </Section>
        </div>
      )}
    </>
  );
}
