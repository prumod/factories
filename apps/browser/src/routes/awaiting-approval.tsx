/** Where the backend sends a non-owner GitHub user whose request is waiting for the owner's decision. */
import { createFileRoute } from "@tanstack/react-router";
import { Clock } from "lucide-react";

import { Notice } from "@/components/notice";

export const Route = createFileRoute("/awaiting-approval")({
  head: () => ({ meta: [{ title: "Awaiting approval · Factory" }] }),
  component: AwaitingApproval,
});

function AwaitingApproval() {
  return (
    <Notice icon={Clock} title="Awaiting approval">
      Your request to use this dashboard is waiting for the owner to approve it. Try signing in again once approved.
    </Notice>
  );
}
