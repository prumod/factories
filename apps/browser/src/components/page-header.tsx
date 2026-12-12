import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Fragment } from "react";

/** A screen above this one in the header. */
type Parent =
  | { label: string; to: "/runs" }
  | { label: string; to: "/factories/$factory/workers" | "/factories/$factory/threads"; params: { factory: string } };

/** The bar on top of every screen, like the reference dashboard's breadcrumb header: the factory a screen belongs to, the parent screen, then this one. */
export function PageHeader({
  title,
  factory,
  parent,
  heading = true,
  action,
}: {
  title: string;
  factory?: string;
  parent?: Parent;
  heading?: boolean;
  action?: ReactNode;
}) {
  const crumbs = [
    factory && <span className="text-muted-foreground">{factory}</span>,
    parent && (
      <Link
        to={parent.to}
        params={"params" in parent ? parent.params : {}}
        className="text-muted-foreground hover:text-foreground"
      >
        {parent.label}
      </Link>
    ),
  ].filter(Boolean);
  return (
    <header className="flex h-14 items-center gap-1.5 border-b px-6 text-sm">
      {crumbs.map((crumb, i) => (
        <Fragment key={i}>
          {crumb}
          <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
        </Fragment>
      ))}
      {heading ? <h1 className="font-semibold">{title}</h1> : <span className="font-semibold">{title}</span>}
      {action && <div className="ml-auto">{action}</div>}
    </header>
  );
}
