/**
 * PROTOTYPE, throwaway (question Q13b). The ticket layouts on their own page, outside the sign-in layout,
 * so they render without the backend. Delete with the prototype.
 */
import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { TicketPrototype } from "@/components/prototype/ticket-prototype";

interface PrototypeTicketsSearch {
  /** ?variant= : A (list) or B (list + count line). */
  variant?: string;
  /** ?data= : demo (5 tickets) or many (120 tickets). */
  data?: "demo" | "many";
}

export const Route = createFileRoute("/prototype-tickets")({
  validateSearch: (search: Record<string, unknown>): PrototypeTicketsSearch => ({
    ...(typeof search.variant === "string" && search.variant ? { variant: search.variant } : {}),
    ...(search.data === "many" ? { data: "many" as const } : {}),
  }),
  component: PrototypeTickets,
});

function PrototypeTickets() {
  const { variant = "A", data = "demo" } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  return (
    <TicketPrototype
      variant={variant}
      data={data}
      onVariant={(key) => void navigate({ search: { variant: key, data } })}
      onData={(next) => void navigate({ search: { variant, data: next } })}
    />
  );
}
