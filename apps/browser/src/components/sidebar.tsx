/**
 * The shell's sidebar, laid out like the reference dashboard's: the workspace screens with icons, then each
 * factory as a collapsible group (initial badge, name, chevron) whose screens are indented and have
 * no icons, and the signed-in user at the bottom.
 */
import type { CurrentUser, RegisteredRepository } from "@factory/api";
import { Link } from "@tanstack/react-router";
import { Blocks, Inbox, KeyRound, LogOut, SquarePen, Users, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";
import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";

import { AddFactoryDialog } from "@/components/add-factory-dialog";
import { Chevron } from "@/components/chevron";
import { useFactoryList } from "@/lib/factories";
import { cn } from "@/lib/utils";

type FactoryScreen =
  | "/factories/$factory/chat"
  | "/factories/$factory/workers"
  | "/factories/$factory/automations"
  | "/factories/$factory/stakes"
  | "/factories/$factory/definition"
  | "/factories/$factory/settings";

interface Item {
  label: string;
  /** Workspace screens have one; the factory's screens do not (as in the reference dashboard). */
  icon?: LucideIcon;
  /** The route of a built screen. Items without one are shown greyed out and are not links. */
  to?: "/access" | "/chat" | "/runs" | FactoryScreen;
  /** Shown only to the deployment owner. */
  ownerOnly?: boolean;
}

const WORKSPACE: Array<Item> = [
  { label: "New Chat", icon: SquarePen, to: "/chat" },
  { label: "Inbox", icon: Inbox },
  { label: "Access", icon: Users, to: "/access", ownerOnly: true },
  { label: "Runs", icon: Zap, to: "/runs" },
  { label: "MCPs", icon: Blocks },
  { label: "Secrets", icon: KeyRound },
];

const FACTORY: Array<Item> = [
  { label: "Chat", to: "/factories/$factory/chat" },
  { label: "Workers", to: "/factories/$factory/workers" },
  { label: "Automations", to: "/factories/$factory/automations" },
  { label: "Stakes", to: "/factories/$factory/stakes" },
  { label: "Scorers" },
  { label: "Self-improvement" },
  { label: "Benchmarks" },
  { label: "Definition", to: "/factories/$factory/definition" },
  { label: "Settings", to: "/factories/$factory/settings" },
];

const row = "flex h-8 items-center gap-2.5 rounded-md text-sm [&_svg]:size-4 [&_svg]:shrink-0";

/** `factory` fills the $factory parameter of a factory's screens. */
function NavItem({ item, factory }: { item: Item; factory?: string }) {
  const nested = factory !== undefined;
  const Icon = item.icon;
  if (!item.to) {
    return (
      <li>
        <span
          aria-disabled="true"
          title="Not built yet"
          className={cn(
            row,
            "px-2",
            nested && "pl-9",
            "cursor-not-allowed text-sidebar-muted-foreground/50 select-none",
          )}
        >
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
        params={factory === undefined ? {} : { factory }}
        className={cn(
          row,
          "border border-transparent px-[7px]",
          nested && "pl-[35px]",
          "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[status=active]:border-ring",
        )}
        activeProps={{
          className: "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
          "aria-current": "page",
        }}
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

const STATUS_LABEL: Record<RegisteredRepository["status"], string> = {
  pending: "checking",
  no_configuration: "no configuration",
  invalid_configuration: "invalid configuration",
  running: "running",
  unreachable: "unreachable",
};

/** A registered repository with the state of its factory folder. */
function Registration({ repo, status, reason }: RegisteredRepository) {
  return (
    <li className="px-2 py-1 text-sm">
      <span className="block truncate font-medium text-sidebar-foreground">{repo}</span>
      <span className="block text-xs text-sidebar-muted-foreground">{STATUS_LABEL[status]}</span>
      {reason && <span className="block text-xs break-words text-sidebar-muted-foreground">{reason}</span>}
    </li>
  );
}

export function Sidebar({ user }: { user: CurrentUser }) {
  const { factories, registrations } = useFactoryList();
  const owner = user.role === "owner";
  return (
    <aside className="flex h-dvh w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      <nav aria-label="Dashboard" className="flex-1 overflow-y-auto px-2 pt-4 pb-2">
        <ul className="space-y-0.5">
          {WORKSPACE.flatMap((i) => (!i.ownerOnly || owner ? [<NavItem key={i.label} item={i} />] : []))}
        </ul>
        <div className="group/heading mt-6 mb-1 flex items-center px-2">
          <p className="text-xs font-medium text-sidebar-muted-foreground">
            {factories.length === 1 ? "Factory" : "Factories"}
          </p>
          {owner && <AddFactoryDialog />}
        </div>
        {factories.map((factory) => (
          <Collapsible key={factory} defaultOpen>
            <CollapsibleTrigger className={cn(row, "px-2 font-medium text-sidebar-foreground hover:bg-sidebar-accent")}>
              <span
                aria-hidden
                className="flex size-5 items-center justify-center rounded bg-primary/25 text-[11px] font-semibold text-primary-text"
              >
                {factory.slice(0, 1).toUpperCase()}
              </span>
              <span className="truncate">{factory}</span>
              <Chevron className="ml-auto text-sidebar-muted-foreground" />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <ul aria-label={factory} className="mt-0.5 space-y-0.5">
                {FACTORY.map((i) => (
                  <NavItem key={i.label} item={i} factory={factory} />
                ))}
              </ul>
            </CollapsiblePanel>
          </Collapsible>
        ))}
        {registrations.length > 0 && (
          <ul aria-label="Registered repositories" className="mt-1 space-y-0.5">
            {registrations.map((r) => (
              <Registration key={r.repo} {...r} />
            ))}
          </ul>
        )}
      </nav>
      <div className="flex items-center gap-2.5 border-t border-sidebar-border px-3 py-3" aria-label="Signed in as">
        <Avatar className="size-7 rounded-full bg-muted text-xs text-sidebar-foreground">
          <AvatarImage src={user.avatarUrl} alt={user.name} />
          <AvatarFallback>{initials(user.name)}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-sm">{user.name}</span>
        <form method="post" action="/auth/signout">
          <Button
            type="submit"
            data-variant="ghost"
            aria-label="Sign out"
            title="Sign out"
            className="text-sidebar-foreground hover:text-accent-foreground"
          >
            <LogOut />
          </Button>
        </form>
      </div>
    </aside>
  );
}
