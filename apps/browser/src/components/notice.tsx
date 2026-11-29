/** A centred, full-page message for the screens outside the shell (not allowed, signed out). */
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export function Notice({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center px-6">
      <div className="w-full max-w-sm rounded-lg border bg-card p-6 text-card-foreground">
        <Icon aria-hidden className="mb-4 size-6 text-muted-foreground" />
        <h1 className="text-base font-semibold">{title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{children}</p>
        {action && <div className="mt-5">{action}</div>}
      </div>
    </main>
  );
}
