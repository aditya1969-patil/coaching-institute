import type { Metadata } from "next";

// CSR screen (interactive/mutating) under the SSR /app shell; this server
// layout only provides the page title/metadata.
export const metadata: Metadata = { title: "Plan & Billing" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
