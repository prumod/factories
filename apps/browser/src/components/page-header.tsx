import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";

/** The bar on top of every screen, like Warp's breadcrumb header: the parent screen, then this one. */
export function PageHeader({ title, parent, heading = true }: { title: string; parent?: { label: string; to: "/runs" | "/agents" }; heading?: boolean }) {
  return (
    <header className="flex h-14 items-center gap-1.5 border-b px-6 text-sm">
      {parent && (
        <>
          <Link to={parent.to} className="text-muted-foreground hover:text-foreground">
            {parent.label}
          </Link>
          <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
        </>
      )}
      {heading ? <h1 className="font-semibold">{title}</h1> : <span className="font-semibold">{title}</span>}
    </header>
  );
}
