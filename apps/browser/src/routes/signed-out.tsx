/** After sign-out. It does not sign in again by itself: GitHub would let the same account straight back in. */
import { createFileRoute } from "@tanstack/react-router";
import { LogOut } from "lucide-react";

import { Notice } from "@/components/notice";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/signed-out")({
  head: () => ({ meta: [{ title: "Signed out · Factory" }] }),
  component: SignedOutPage,
});

function SignedOutPage() {
  return (
    <Notice
      icon={LogOut}
      title="Signed out"
      action={
        <Button asChild>
          <a href="/auth/signin?next=%2F">Sign in with GitHub</a>
        </Button>
      }
    >
      Your dashboard session has ended on this browser.
    </Notice>
  );
}
