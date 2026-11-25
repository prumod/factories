/** Every screen behind sign-in: without a session the browser goes to GitHub and comes back here. */
import { createFileRoute, Outlet } from "@tanstack/react-router";

import { Sidebar } from "@/components/sidebar";
import { api, signIn, SignedOut } from "@/lib/api";

export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    try {
      const [user] = await Promise.all([
        context.queryClient.ensureQueryData({ queryKey: ["me"], queryFn: api.me }),
        context.queryClient.ensureQueryData({ queryKey: ["factories"], queryFn: api.factories }),
      ]);
      return { user };
    } catch (error) {
      if (error instanceof SignedOut) signIn(location.href);
      throw error;
    }
  },
  component: AppLayout,
});

function AppLayout() {
  const { user } = Route.useRouteContext();
  return (
    <div className="flex h-dvh">
      <Sidebar user={user} />
      <main className="min-w-0 flex-1 overflow-y-auto">
        <Outlet />
      </main>
    </div>
  );
}
