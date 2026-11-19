/** Every screen behind sign-in: without a session the browser goes to GitHub and comes back here. */
import { createFileRoute, Outlet } from "@tanstack/react-router";

import { Sidebar } from "@/components/sidebar";
import { api, signIn, SignedOut } from "@/lib/api";

export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    try {
      const [user, factory] = await Promise.all([
        context.queryClient.ensureQueryData({ queryKey: ["me"], queryFn: api.me }),
        context.queryClient.ensureQueryData({ queryKey: ["factory"], queryFn: api.factory }),
      ]);
      return { user, factory };
    } catch (e) {
      if (e instanceof SignedOut) signIn(location.href);
      throw e;
    }
  },
  component: AppLayout,
});

function AppLayout() {
  const { user, factory } = Route.useRouteContext();
  return (
    <div className="flex h-dvh">
      <Sidebar factoryName={factory.name} user={user} />
      <main className="min-w-0 flex-1 overflow-y-auto">
        <Outlet />
      </main>
    </div>
  );
}
