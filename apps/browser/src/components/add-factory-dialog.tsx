/** The dialog behind the sidebar's add button: pick one of the repositories the factory can see to register it. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@ui-sdk/react/dialog";
import { Listbox, ListboxItem } from "@ui-sdk/react/listbox";

import { api, registerRepository, SignedOut, startConnect, syncConnections } from "@/lib/api";
import { cn } from "@/lib/utils";

const message = (e: unknown) => (e instanceof Error ? e.message : "something went wrong");

/** What the dashboard says about the connect flow that just returned (`?connect=` in its URL). */
const CONNECT_NOTICE: Record<string, { ok: boolean; text: string }> = {
  done: { ok: true, text: "GitHub is connected." },
  none: {
    ok: false,
    text: "GitHub lists no installation of the App for your account yet. Use the Connect button below to install it.",
  },
  expired: {
    ok: false,
    text: "That connect link expired or is unknown, so nothing was connected. Choose Connect GitHub to start again.",
  },
  refused: {
    ok: false,
    text: "The GitHub account that signed in cannot connect this factory, so nothing was connected.",
  },
  error: { ok: false, text: "GitHub could not confirm the installation, so nothing was connected. Try again." },
};

/** Starts a redirect flow (GitHub's install page, or syncing existing installations) and stays pending while the browser leaves. */
function RedirectButton({
  label,
  start,
  variant,
  onError,
}: {
  label: string;
  start: () => Promise<string>;
  variant?: "ghost";
  onError: (e: unknown) => void;
}) {
  return (
    <Button
      data-variant={variant}
      onClick={async () => {
        try {
          window.location.assign(await start());
          // Stay pending while the browser leaves for GitHub.
          await new Promise(() => {});
        } catch (error) {
          if (error instanceof SignedOut) window.location.reload();
          onError(error);
        }
      }}
    >
      {label}
    </Button>
  );
}

/** Mounted only while the dialog is open, so each opening reads the list from GitHub again. */
function RepositoryPicker({ onRegistered }: { onRegistered: () => void }) {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["repositories"], queryFn: api.repositories, staleTime: 0, gcTime: 0 });
  const register = useMutation({
    mutationFn: registerRepository,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["factories"] });
      onRegistered();
    },
  });
  const [connectFailure, setConnectFailure] = useState<unknown>(null);
  const failure = connectFailure ?? list.error ?? register.error;
  if (failure instanceof SignedOut) window.location.reload();

  return (
    <div data-slot="stack">
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {message(failure)}
        </p>
      )}
      {list.isPending && <p className="text-sm text-muted-foreground">Reading the repositories from GitHub…</p>}
      {list.data && list.data.connections === 0 && (
        <p className="text-sm text-muted-foreground">No GitHub account is connected yet.</p>
      )}
      {list.data && list.data.connections > 0 && list.data.repositories.length === 0 && (
        <p className="text-sm text-muted-foreground">GitHub lets the factory see no repository yet.</p>
      )}
      {list.data && list.data.repositories.length > 0 && (
        <Listbox
          aria-label="Repositories"
          value={null}
          onValueChange={(repo) => repo && register.mutate(repo)}
          disabled={register.isPending}
        >
          {list.data.repositories.map(({ repo, registered }) => (
            <ListboxItem
              key={repo}
              value={repo}
              disabled={registered}
              className={cn("justify-between", registered && "text-muted-foreground")}
            >
              {repo}
              {registered && <span className="text-xs">registered</span>}
            </ListboxItem>
          ))}
        </Listbox>
      )}
      {list.data && (
        <div className="flex flex-wrap items-center gap-2">
          <RedirectButton
            label={list.data.connections > 0 ? "Connect another GitHub account" : "Connect GitHub"}
            start={startConnect}
            onError={setConnectFailure}
          />
          <RedirectButton
            label="Sync from GitHub"
            start={syncConnections}
            variant="ghost"
            onError={setConnectFailure}
          />
        </div>
      )}
    </div>
  );
}

export function AddFactoryDialog() {
  const [open, setOpenState] = useState(false);
  const [notice, setNotice] = useState<(typeof CONNECT_NOTICE)[string] | null>(null);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    if (!next) setNotice(null);
  };
  // GitHub returned the owner from the install page: reopen the dialog on its own and say how it went.
  useEffect(() => {
    const result = new URLSearchParams(window.location.search).get("connect");
    if (result === null) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("connect");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    setNotice(CONNECT_NOTICE[result] ?? null);
    setOpen(true);
  }, []);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        aria-label="Add a factory"
        title="Add a factory"
        // Hidden until the heading's row is hovered; always shown where hovering is impossible; shown when focused from the keyboard.
        className="ml-auto size-6 text-sidebar-muted-foreground opacity-0 transition-opacity group-hover/heading:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <Plus />
      </DialogTrigger>
      <DialogBackdrop />
      <DialogContent>
        <div data-slot="stack">
          <DialogTitle>Add a factory</DialogTitle>
          <DialogDescription>Choose a repository to register. Nothing is written to it.</DialogDescription>
        </div>
        {open && notice && (
          <p
            role={notice.ok ? "status" : "alert"}
            className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive")}
          >
            {notice.text}
          </p>
        )}
        {open && <RepositoryPicker onRegistered={() => setOpen(false)} />}
        <DialogClose aria-label="Close">
          <X aria-hidden="true" />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
