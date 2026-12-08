/** Owner-only dashboard access management: view pending, approved and denied requests and decide pending ones. */
import type { AccessRequest, AccessRequestStatus } from "@factory/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";
import { Button } from "@ui-sdk/react/button";
import { useState } from "react";

import { PageHeader } from "@/components/page-header";
import { api, decideAccessRequest, SignedOut } from "@/lib/api";
import { startTime } from "@/lib/format";

export const Route = createFileRoute("/_app/access")({ component: Access });

const POLL_MS = 3000;

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

function RequestRow({
  request,
  busy,
  onDecide,
}: {
  request: AccessRequest;
  busy: boolean;
  onDecide?: (action: "approve" | "deny") => void;
}) {
  return (
    <li className="flex items-center justify-between gap-4 border-t py-3 first:border-t-0">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar className="size-8 shrink-0 rounded-full bg-muted text-xs">
          <AvatarImage src={request.avatarUrl} alt={request.name} />
          <AvatarFallback>{initials(request.name)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{request.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            @{request.login} · Requested <time dateTime={request.requestedAt}>{startTime(request.requestedAt)}</time>
            {request.decidedAt && (
              <>
                {" "}
                · Decided <time dateTime={request.decidedAt}>{startTime(request.decidedAt)}</time>
              </>
            )}
          </p>
        </div>
      </div>
      {onDecide && (
        <div className="flex shrink-0 items-center gap-2">
          <Button
            data-variant="ghost"
            disabled={busy}
            onClick={() => onDecide("deny")}
            className="h-8 text-muted-foreground hover:text-foreground"
          >
            Deny
          </Button>
          <Button
            data-variant="solid"
            disabled={busy}
            aria-busy={busy}
            onClick={() => onDecide("approve")}
            className="h-8 px-3.5"
          >
            Approve
          </Button>
        </div>
      )}
    </li>
  );
}

const SECTIONS: Array<{ status: AccessRequestStatus; title: string; empty: string }> = [
  { status: "pending", title: "Pending", empty: "No pending requests." },
  { status: "approved", title: "Approved", empty: "No approved members." },
  { status: "denied", title: "Denied", empty: "No denied requests." },
];

function Access() {
  const { user } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const [deciding, setDeciding] = useState<string | null>(null);
  const isOwner = user.role === "owner";

  const { data, error } = useQuery({
    queryKey: ["access-requests"],
    queryFn: api.accessRequests,
    enabled: isOwner,
    refetchInterval: POLL_MS,
  });

  const decide = useMutation({
    mutationFn: ({ login, action }: { login: string; action: "approve" | "deny" }) =>
      decideAccessRequest(login, action),
    onMutate: ({ login }) => setDeciding(login),
    onSettled: () => setDeciding(null),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["access-requests"] }),
  });

  const failure = error ?? decide.error;
  if (failure instanceof SignedOut) window.location.reload();

  if (!isOwner) {
    return (
      <>
        <PageHeader title="Access" />
        <p className="px-6 py-6 text-sm text-muted-foreground">
          Only the owner can view and manage dashboard access requests.
        </p>
      </>
    );
  }

  const requests = data?.requests ?? [];
  return (
    <>
      <PageHeader title="Access" />
      <div className="mx-auto max-w-4xl space-y-4 px-6 py-6">
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure instanceof Error ? failure.message : "Could not load access requests."}
          </p>
        )}
        {SECTIONS.map(({ status, title, empty }) => {
          const items = requests.filter((r) => r.status === status);
          const id = `access-${status}`;
          return (
            <section key={status} aria-labelledby={id} className="rounded-lg border bg-card px-5 py-4">
              <h2 id={id} className="mb-1 text-base font-semibold">
                {title}
              </h2>
              {items.length === 0 ? (
                <p className="py-2 text-sm text-muted-foreground">{empty}</p>
              ) : (
                <ul>
                  {items.map((request) => (
                    <RequestRow
                      key={request.login}
                      request={request}
                      busy={deciding === request.login}
                      onDecide={
                        status === "pending" ? (action) => decide.mutate({ login: request.login, action }) : undefined
                      }
                    />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}
