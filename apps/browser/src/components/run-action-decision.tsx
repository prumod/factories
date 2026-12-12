import { Button } from "@ui-sdk/react/button";
import { LoaderCircle } from "lucide-react";

export function RunActionDecision({
  busy,
  confirm,
  approveDisabled = false,
  rejectDisabled = false,
  approve,
  reject,
}: {
  busy: boolean;
  confirm?: string;
  approveDisabled?: boolean;
  rejectDisabled?: boolean;
  approve: () => void;
  reject: () => void;
}) {
  return (
    <footer className="flex items-center gap-2 border-t bg-background/40 px-4 py-2.5">
      <p className="mr-auto text-xs text-muted-foreground">Nothing changes until you approve.</p>
      <Button
        data-variant="ghost"
        disabled={busy || rejectDisabled}
        onClick={reject}
        className="h-8 text-muted-foreground hover:text-foreground"
      >
        Reject
      </Button>
      <Button
        data-variant="solid"
        disabled={busy || approveDisabled}
        aria-busy={busy}
        onClick={approve}
        data-agent-confirm={confirm}
        className="h-8 px-3.5"
      >
        {busy && <LoaderCircle aria-hidden className="size-3.5 animate-spin" />}
        {busy && (
          <span role="status" className="sr-only">
            Approving
          </span>
        )}
        Approve
      </Button>
    </footer>
  );
}
