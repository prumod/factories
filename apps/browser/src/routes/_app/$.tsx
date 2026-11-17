/** Any other path: behind sign-in like every screen, then "not found" inside the shell. */
import { createFileRoute } from "@tanstack/react-router";

import { PageHeader } from "@/components/page-header";

export const Route = createFileRoute("/_app/$")({
  component: NotFound,
});

function NotFound() {
  return (
    <>
      <PageHeader title="Page not found" />
      <div className="px-6 py-10 text-sm text-muted-foreground">There is no screen at this address.</div>
    </>
  );
}
