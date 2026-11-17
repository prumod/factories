/** The bar on top of every screen, like Warp's breadcrumb header. */
export function PageHeader({ title }: { title: string }) {
  return (
    <header className="flex h-14 items-center border-b px-6">
      <h1 className="text-sm font-semibold">{title}</h1>
    </header>
  );
}
