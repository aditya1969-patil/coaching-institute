"use client";
import { Button } from "@/components/ui/button";

export default function AppErrorPage({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-destructive/40 bg-destructive/5 py-14 text-center">
      <p className="font-semibold">This screen could not load</p>
      <p className="mt-1 max-w-md px-4 text-sm text-muted-foreground">
        {error.message || "Please try again."}
      </p>
      <Button type="button" variant="outline" className="mt-4" onClick={reset}>Retry</Button>
    </div>
  );
}
