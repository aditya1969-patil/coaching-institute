/** Instant, perceptible skeleton shown by every /app/* segment loading.tsx
 *  while the next route streams in (shell + sidebar stay put). */
export function PageSkeleton({ label = "Loading…" }: { label?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label}>
      <div className="mb-6 space-y-2">
        <div className="h-8 w-56 max-w-full animate-pulse rounded-md bg-secondary" />
        <div className="h-4 w-80 max-w-full animate-pulse rounded-md bg-secondary" />
        <p className="flex items-center gap-2 pt-1 text-sm font-medium text-muted-foreground">
          <span className="h-2 w-2 animate-ping rounded-full bg-gold" /> {label}
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-32 animate-pulse rounded-xl bg-secondary" />
        ))}
      </div>
      <div className="mt-6 space-y-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-14 animate-pulse rounded-xl bg-secondary" />
        ))}
      </div>
    </div>
  );
}
