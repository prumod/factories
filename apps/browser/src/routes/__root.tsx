import type { QueryClient } from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRootRouteWithContext, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";

import ogImage from "@/assets/factory-og.svg?url";
import styles from "@/styles.css?url";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Factory Dashboard" },
      {
        name: "description",
        content: "Operate software factories, review runs, and guide Workers from one dashboard.",
      },
      { property: "og:type", content: "website" },
      { property: "og:title", content: "Factory Dashboard" },
      {
        property: "og:description",
        content: "Operate software factories, review runs, and guide Workers from one dashboard.",
      },
      { property: "og:image", content: ogImage },
      { name: "twitter:card", content: "summary" },
      { name: "twitter:title", content: "Factory Dashboard" },
      {
        name: "twitter:description",
        content: "Operate software factories, review runs, and guide Workers from one dashboard.",
      },
    ],
    links: [
      { rel: "stylesheet", href: styles },
      { rel: "canonical", href: "/" },
    ],
  }),
  shellComponent: Shell,
  component: Root,
});

function Shell({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function Root() {
  const { queryClient } = Route.useRouteContext();
  return (
    <QueryClientProvider client={queryClient}>
      <Outlet />
    </QueryClientProvider>
  );
}
