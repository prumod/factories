/**
 * The shell's sidebar, laid out like Warp Factories': the workspace screens with icons, then the
 * factory as a collapsible group (initial badge, name, chevron) whose screens are indented and have
 * no icons, and the signed-in user at the bottom.
 */
import type { CurrentUser } from "@factory/api";
import { Link } from "@tanstack/react-router";
import { Blocks, Inbox, KeyRound, LogOut, SquarePen, Zap, type LucideIcon } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";
import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";

import { Chevron } from "@/components/chevron";
import { cn } from "@/lib/utils";

interface Item {
  label: string;
  /** Workspace screens have one; the factory's screens do not (as in Warp). */
  icon?: LucideIcon;
  /** The route of a built screen. Items without one are shown greyed out and are not links. */
  to?: "/chat" | "/runs" | "/agents" | "/automations" | "/definition" | "/settings";
}

const WORKSPACE: Item[] = [
  { label: "New Chat", icon: SquarePen, to: "/chat" },
  { label: "Inbox", icon: Inbox },
  { label: "Runs", icon: Zap, to: "/runs" },
  { label: "MCPs", icon: Blocks },
  { label: "Secrets", icon: KeyRound },
];

const FACTORY: Item[] = [
  { label: "Agents", to: "/agents" },
  { label: "Automations", to: "/automations" },
  { label: "Scorers" },
  { label: "Self-improvement" },
  { label: "Benchmarks" },
  { label: "Definition", to: "/definition" },
  { label: "Settings", to: "/settings" },
];

const row = "flex h-8 items-center gap-2.5 rounded-md text-sm [&_svg]:size-4 [&_svg]:shrink-0";

function NavItem({ item, nested = false }: { item: Item; nested?: boolean }) {
  const Icon = item.icon;
  if (!item.to) {
    return (
      <li>
        <span aria-disabled="true" title="Not built yet" className={cn(row, "px-2", nested && "pl-9", "cursor-not-allowed text-sidebar-muted-foreground/50 select-none")}>
          {Icon && <Icon />}
          {item.label}
        </span>
      </li>
    );
  }
  return (
    <li>
      <Link
        to={item.to}
        className={cn(row, "border border-transparent px-[7px]", nested && "pl-[35px]", "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[status=active]:border-ring")}
        activeProps={{ className: "bg-sidebar-accent font-medium text-sidebar-accent-foreground", "aria-current": "page" }}
      >
        {Icon && <Icon />}
        {item.label}
      </Link>
    </li>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

export function Sidebar({ factoryName, user }: { factoryName: string; user: CurrentUser }) {
  return (
    <aside className="flex h-dvh w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      <nav aria-label="Dashboard" className="flex-1 overflow-y-auto px-2 pt-4 pb-2">
        <ul className="space-y-0.5">
          {WORKSPACE.map((i) => (
            <NavItem key={i.label} item={i} />
          ))}
        </ul>
        <p className="mt-6 mb-1 px-2 text-xs font-medium text-sidebar-muted-foreground">Factory</p>
        <Collapsible defaultOpen>
          <CollapsibleTrigger className={cn(row, "px-2 font-medium text-sidebar-foreground hover:bg-sidebar-accent")}>
            <span aria-hidden className="flex size-5 items-center justify-center rounded bg-primary/25 text-[11px] font-semibold text-primary-text">
              {factoryName.slice(0, 1).toUpperCase()}
            </span>
            <span className="truncate">{factoryName}</span>
            <Chevron className="ml-auto text-sidebar-muted-foreground" />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="mt-0.5 space-y-0.5">
              {FACTORY.map((i) => (
                <NavItem key={i.label} item={i} nested />
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </nav>
      <div className="flex items-center gap-2.5 border-t border-sidebar-border px-3 py-3" aria-label="Signed in as">
        <Avatar className="size-7 rounded-full bg-muted text-xs text-sidebar-foreground">
          <AvatarImage src={user.avatarUrl} alt={user.name} />
          <AvatarFallback>{initials(user.name)}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-sm">{user.name}</span>
        <form method="post" action="/auth/signout">
          <Button type="submit" data-variant="ghost" aria-label="Sign out" title="Sign out" className="text-sidebar-foreground hover:text-accent-foreground">
            <LogOut />
          </Button>
        </form>
      </div>
    </aside>
  );
}
