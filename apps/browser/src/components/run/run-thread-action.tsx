/** The run page's way into the run's thread: Open Thread when it has one, else Create Thread. */
import type { RunDetail, RunThreadLookup } from "@factory/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";

import { api, getOrCreateRunThread } from "@/lib/api";
import { threadPage } from "@/lib/paths";

export function RunThreadAction({ run }: { run: RunDetail }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const queryKey = ["run-thread", run.factory, run.id];
  // A run of a factory this process no longer loads answers 404: it offers no thread.
  const { data } = useQuery({ queryKey, queryFn: () => api.runThread(run.factory, run.id) });
  const create = useMutation({
    mutationFn: () => getOrCreateRunThread(run.factory, run.id),
    onSuccess: (thread) => {
      queryClient.setQueryData<RunThreadLookup>(queryKey, { thread });
      void queryClient.invalidateQueries({ queryKey: ["threads", run.factory] });
      return navigate(threadPage(run.factory, thread.id));
    },
  });
  if (!data) return null;
  if (data.thread) {
    return (
      <Button
        data-variant="solid"
        render={<Link {...threadPage(run.factory, data.thread.id)} />}
        className="h-8 shrink-0 px-3.5"
      >
        Open Thread
      </Button>
    );
  }
  return (
    <div className="flex shrink-0 items-center gap-3">
      {create.isError && (
        <span role="alert" className="text-sm text-destructive">
          The thread could not be created.
        </span>
      )}
      <Button
        data-variant="solid"
        disabled={create.isPending}
        aria-busy={create.isPending}
        onClick={() => create.mutate()}
        className="h-8 px-3.5"
      >
        Create Thread
      </Button>
    </div>
  );
}
