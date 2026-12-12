import type { NewRunRequest } from "@factory/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio";
import { Textarea } from "@ui-sdk/react/textarea";
import { X } from "lucide-react";
import { useState } from "react";

import { createRun, getOrCreateRunThread } from "@/lib/api";
import { runPage, threadPage } from "@/lib/paths";

function NewRunForm({
  factories,
  selectedFactory,
  close,
}: {
  factories: Array<string>;
  selectedFactory?: string;
  close: () => void;
}) {
  const [kind, setKind] = useState<NewRunRequest["kind"]>("task");
  const [factory, setFactory] = useState(
    selectedFactory && factories.includes(selectedFactory) ? selectedFactory : factories[0]!,
  );
  const navigate = useNavigate();
  const client = useQueryClient();
  const submit = useMutation({
    mutationFn: (request: NewRunRequest) => createRun(factory, request),
    onSuccess: async ({ run }) => {
      close();
      void client.invalidateQueries({ queryKey: ["runs"] });
      if (run.kind === "question") {
        const thread = await getOrCreateRunThread(run.factory, run.id).catch(() => null);
        if (thread) return navigate(threadPage(run.factory, thread.id));
      }
      return navigate(runPage(run.id));
    },
  });
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (submit.isPending) return;
        const data = new FormData(event.currentTarget);
        submit.mutate(
          kind === "task"
            ? { kind, issue: Number(data.get("issue")) }
            : { kind, text: String(data.get("question") ?? "") },
        );
      }}
    >
      <label className="grid gap-1 text-sm font-medium">
        Factory
        <select
          name="factory"
          value={factory}
          onChange={(event) => setFactory(event.target.value)}
          disabled={submit.isPending}
          className="h-9 rounded-md border border-input bg-card px-2"
        >
          {factories.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      <RadioGroup
        aria-label="Run type"
        className="flex gap-4 text-sm"
        name="kind"
        disabled={submit.isPending}
        value={kind}
        onValueChange={(value) => setKind(value === "question" ? "question" : "task")}
      >
        <label data-slot="label">
          <Radio value="task">
            <RadioIndicator />
          </Radio>
          Task
        </label>
        <label data-slot="label">
          <Radio value="question">
            <RadioIndicator />
          </Radio>
          Question
        </label>
      </RadioGroup>
      {kind === "question" ? (
        <Field name="question">
          <FieldLabel>Question</FieldLabel>
          <Textarea required rows={4} maxLength={16_000} disabled={submit.isPending} />
        </Field>
      ) : (
        <Field name="issue">
          <FieldLabel>GitHub issue number</FieldLabel>
          <Input type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1} required disabled={submit.isPending} />
        </Field>
      )}
      {submit.error && (
        <p role="alert" className="text-sm text-destructive">
          {submit.error.message}
        </p>
      )}
      <Button type="submit" data-variant="solid" disabled={submit.isPending} aria-busy={submit.isPending}>
        {kind === "question" ? "Ask question" : "Start task"}
      </Button>
    </form>
  );
}

export function NewRunDialog({ factories, selectedFactory }: { factories: Array<string>; selectedFactory?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger data-variant="solid">New run</DialogTrigger>
      <DialogBackdrop />
      <DialogContent>
        <DialogTitle>New run</DialogTitle>
        {open && <NewRunForm factories={factories} selectedFactory={selectedFactory} close={() => setOpen(false)} />}
        <DialogClose aria-label="Close">
          <X aria-hidden="true" />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
