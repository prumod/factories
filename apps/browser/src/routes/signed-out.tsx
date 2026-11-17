/** After sign-out. It does not sign in again by itself: GitHub would let the same account straight back in. */
import { createFileRoute } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { LogOut } from "lucide-react";

import { Notice } from "@/components/notice";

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
        <Button data-variant="solid" render={<a href="/auth/signin?next=%2F" />} className="h-9 px-4">
          Sign in with GitHub
        </Button>
      }
    >
      Your dashboard session has ended on this browser.
    </Notice>
  );
}
