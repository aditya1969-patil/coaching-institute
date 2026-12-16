import { cn } from "@/lib/utils";

/** Server-safe logo (no hooks) so SSG/SSR shells can render it directly. */
export function Logo({ size = "md", light = false }: { size?: "sm" | "md" | "lg"; light?: boolean }) {
  const box = size === "lg" ? "h-12 w-12 text-xl" : size === "sm" ? "h-8 w-8 text-sm" : "h-10 w-10 text-base";
  return (
    <span className="inline-flex items-center gap-2.5">
      <span className={cn("flex items-center justify-center rounded-xl bg-gradient-to-br from-[#4338CA] to-[#312E81] font-bold text-[#FBBF24] shadow", box)}>A</span>
      <span className={cn("font-bold tracking-tight", size === "lg" ? "text-2xl" : "text-lg", light ? "text-white" : "")}>
        Apex<span className="text-gold">Learn</span>
      </span>
    </span>
  );
}
