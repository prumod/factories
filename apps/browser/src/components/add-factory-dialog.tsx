/** The dialog behind the sidebar's add button: pick one of the repositories the factory can see to register it. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog";
import { Listbox, ListboxItem } from "@ui-sdk/react/listbox";

import { api, registerRepository, SignedOut } from "@/lib/api";
import { cn } from "@/lib/utils";

const message = (e: unknown) => (e instanceof Error ? e.message : "something went wrong");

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
  const failure = list.error ?? register.error;
  if (failure instanceof SignedOut) window.location.reload();

  return (
    <div data-slot="stack">
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {message(failure)}
        </p>
      )}
      {list.isPending && <p className="text-sm text-muted-foreground">Reading the repositories from GitHub…</p>}
      {list.data && list.data.repositories.length === 0 && <p className="text-sm text-muted-foreground">GitHub lets the factory see no repository yet.</p>}
      {list.data && list.data.repositories.length > 0 && (
        <Listbox aria-label="Repositories" value={null} onValueChange={(repo) => repo && register.mutate(repo)} disabled={register.isPending}>
          {list.data.repositories.map(({ repo, registered }) => (
            <ListboxItem key={repo} value={repo} disabled={registered} className={cn("justify-between", registered && "text-muted-foreground")}>
              {repo}
              {registered && <span className="text-xs">registered</span>}
            </ListboxItem>
          ))}
        </Listbox>
      )}
    </div>
  );
}

export function AddFactoryDialog() {
  const [open, setOpen] = useState(false);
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
        {open && <RepositoryPicker onRegistered={() => setOpen(false)} />}
        <DialogClose aria-label="Close">
          <X aria-hidden="true" />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
