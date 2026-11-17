/** Every screen behind sign-in: without a session the browser goes to GitHub and comes back here. */
import { createFileRoute, Outlet } from "@tanstack/react-router";

import { api, signIn, SignedOut } from "@/lib/api";

export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    try {
      const user = await context.queryClient.ensureQueryData({ queryKey: ["me"], queryFn: api.me });
      return { user };
    } catch (e) {
      if (e instanceof SignedOut) signIn(location.href);
      throw e;
    }
  },
  component: AppLayout,
});

function AppLayout() {
  return (
    <div className="flex h-dvh">
      <main className="min-w-0 flex-1 overflow-y-auto">
        <Outlet />
      </main>
    </div>
  );
}
