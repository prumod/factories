import { ChevronRight } from "lucide-react";

import { cn } from "@/lib/utils";

export function Chevron({ className }: { className?: string }) {
  return <ChevronRight aria-hidden data-slot="chevron" className={cn("size-4 shrink-0", className)} />;
}
