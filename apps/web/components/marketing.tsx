import Link from "next/link";
import { Logo } from "@/components/logo";

export { MarketingHeader } from "@/components/marketing-header";

export function MarketingFooter() {
  return (
    <footer className="border-t bg-[#1E1B4B] text-indigo-100">
      <div className="mx-auto grid max-w-7xl gap-8 px-4 py-12 sm:px-6 md:grid-cols-4">
        <div>
          <Logo light />
          <p className="mt-3 text-sm text-indigo-300">Coaching institute management + LMS for JEE, NEET and Foundation institutes.</p>
        </div>
        <div>
          <p className="mb-3 font-semibold text-white">Product</p>
          <ul className="space-y-2 text-sm text-indigo-300">
            <li><Link href="/#features" className="hover:text-white">Features</Link></li>
            <li><Link href="/pricing" className="hover:text-white">Pricing</Link></li>
            <li><Link href="/pwa-guide" className="hover:text-white">Install the app</Link></li>
          </ul>
        </div>
        <div>
          <p className="mb-3 font-semibold text-white">Institutes</p>
          <ul className="space-y-2 text-sm text-indigo-300">
            <li><Link href="/i/apex-academy" className="hover:text-white">Apex Academy (demo)</Link></li>
            <li><Link href="/register" className="hover:text-white">Create your institute</Link></li>
            <li><Link href="/login" className="hover:text-white">Staff login</Link></li>
          </ul>
        </div>
        <div>
          <p className="mb-3 font-semibold text-white">Support</p>
          <ul className="space-y-2 text-sm text-indigo-300">
            <li><a href="mailto:adityapatil9355@gmail.com" className="hover:text-white">adityapatil9355@gmail.com</a></li>
            <li>Mon–Sat, 10am–7pm IST</li>
          </ul>
        </div>
      </div>
      <div className="border-t border-white/10 py-4 text-center text-xs text-indigo-400">
        ApexLearn · Built for coaching institutes across India · Prices in INR
      </div>
    </footer>
  );
}
