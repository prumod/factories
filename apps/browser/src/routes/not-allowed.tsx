/** Where the backend sends a GitHub user whose access request was denied. Shows no factory data. */
import { createFileRoute } from "@tanstack/react-router";
import { ShieldX } from "lucide-react";

import { Notice } from "@/components/notice";

export const Route = createFileRoute("/not-allowed")({
  head: () => ({ meta: [{ title: "Not allowed · Factory" }] }),
  component: NotAllowed,
});

function NotAllowed() {
  return (
    <Notice icon={ShieldX} title="Not allowed">
      Your GitHub account is not allowed to use this dashboard.
    </Notice>
  );
}
