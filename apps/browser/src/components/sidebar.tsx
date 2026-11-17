/** The shell's sidebar, laid out like Warp Factories': the factory on top, the screens, the signed-in user at the bottom. */
import type { CurrentUser } from "@factory/api";
import { Link } from "@tanstack/react-router";
import { Blocks, Bot, FileCode, FlaskConical, Gauge, Inbox, KeyRound, LogOut, Settings, Sparkles, SquarePen, Workflow, Zap, type LucideIcon } from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface Item {
  label: string;
  icon: LucideIcon;
  /** The route of a built screen. Items without one are shown greyed out and are not links. */
  to?: "/runs";
}

const WORKSPACE: Item[] = [
  { label: "New Chat", icon: SquarePen },
  { label: "Inbox", icon: Inbox },
  { label: "Runs", icon: Zap, to: "/runs" },
  { label: "MCPs", icon: Blocks },
  { label: "Secrets", icon: KeyRound },
];

const FACTORY: Item[] = [
  { label: "Agents", icon: Bot },
  { label: "Automations", icon: Workflow },
  { label: "Scorers", icon: Gauge },
  { label: "Self-improvement", icon: Sparkles },
  { label: "Benchmarks", icon: FlaskConical },
  { label: "Definition", icon: FileCode },
  { label: "Settings", icon: Settings },
];

const row = "flex h-8 items-center gap-2.5 rounded-md px-2 text-sm [&_svg]:size-4 [&_svg]:shrink-0";

function NavItem({ item }: { item: Item }) {
  const Icon = item.icon;
  if (!item.to) {
    return (
      <li>
        <span aria-disabled="true" title="Not built yet" className={cn(row, "cursor-not-allowed text-sidebar-muted-foreground/50 select-none")}>
          <Icon />
          {item.label}
        </span>
      </li>
    );
  }
  return (
    <li>
      <Link
        to={item.to}
        className={cn(row, "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground")}
        activeProps={{ className: "bg-sidebar-accent text-sidebar-accent-foreground", "aria-current": "page" }}
      >
        <Icon />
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
      <div className="flex h-14 items-center gap-2.5 px-4">
        <span aria-hidden className="flex size-6 items-center justify-center rounded-md bg-primary/20 text-xs font-semibold text-primary">
          {factoryName.slice(0, 1).toUpperCase()}
        </span>
        <span className="truncate text-sm font-semibold" data-testid="factory-name">
          {factoryName}
        </span>
      </div>
      <nav aria-label="Dashboard" className="flex-1 overflow-y-auto px-2 py-2">
        <ul className="space-y-0.5">
          {WORKSPACE.map((i) => (
            <NavItem key={i.label} item={i} />
          ))}
        </ul>
        <p className="mt-6 mb-1 px-2 text-xs font-medium text-sidebar-muted-foreground">Factory</p>
        <ul className="space-y-0.5">
          {FACTORY.map((i) => (
            <NavItem key={i.label} item={i} />
          ))}
        </ul>
      </nav>
      <div className="flex items-center gap-2.5 border-t border-sidebar-border px-3 py-3" aria-label="Signed in as">
        <Avatar>
          <AvatarImage src={user.avatarUrl} alt={user.name} />
          <AvatarFallback>{initials(user.name)}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-sm">{user.name}</span>
        <form method="post" action="/auth/signout">
          <Button type="submit" variant="ghost" size="icon" aria-label="Sign out" title="Sign out">
            <LogOut />
          </Button>
        </form>
      </div>
    </aside>
  );
}
