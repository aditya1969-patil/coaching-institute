"use client";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/store";

export function ThemeToggle({ className }: { className?: string }) {
  const theme = useAuth((s) => s.theme);
  const toggle = useAuth((s) => s.toggleTheme);
  return (
    <Button type="button" variant="ghost" size="icon" onClick={toggle} aria-label="Toggle theme" className={className}>
      {theme === "dark" ? <Sun /> : <Moon />}
    </Button>
  );
}
