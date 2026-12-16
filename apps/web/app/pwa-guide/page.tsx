import type { Metadata } from "next";
import { MoreVertical, Share, Smartphone } from "lucide-react";
import { MarketingFooter, MarketingHeader } from "@/components/marketing";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PushSubscribeButton } from "@/components/push";
import { InstallButton } from "./install-button";

const IOS_STEPS = [
  { title: "Open this site in Safari", body: "On iPhone, installing works only from Safari — not Chrome or Instagram's in-app browser. Copy the link and paste it into Safari." },
  { title: "Tap the Share button", body: "It is the square with an upward arrow, at the bottom of Safari." },
  { title: "Choose “Add to Home Screen”", body: "Scroll down in the share sheet and tap Add to Home Screen, then tap Add." },
  { title: "Open ApexLearn from your home screen", body: "It now opens full-screen like a native app, with its own icon." },
  { title: "Allow notifications", body: "Log in, open Profile, and tap Enable push notifications. iPhone push needs iOS 16.4 or newer and the installed app." },
];

const ANDROID_STEPS = [
  { title: "Open this site in Chrome", body: "Use Chrome on Android for the one-tap install prompt." },
  { title: "Tap “Install app”", body: "Use the button below, or Chrome menu (three dots) → Install app / Add to Home screen." },
  { title: "Allow notifications", body: "After installing, log in and enable push notifications from your Profile." },
];

export const metadata: Metadata = {
  title: "Install the app",
  description: "Install ApexLearn on iPhone (Safari → Add to Home Screen) or Android (Chrome) — free, no app store.",
};

// Fully static (SSG); install/push buttons are small client islands.
export default function PwaGuidePage() {
  return (
    <div className="min-h-screen">
      <MarketingHeader />
      <main className="mx-auto max-w-5xl px-4 py-14 sm:px-6">
        <div className="flex items-center gap-3">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-secondary text-primary"><Smartphone className="h-7 w-7" /></span>
          <div>
            <h1 className="text-3xl font-extrabold tracking-tight">Install the ApexLearn app</h1>
            <p className="text-sm text-muted-foreground">Free, no app store, works offline for cached pages and material.</p>
          </div>
        </div>

        <div className="mt-8 flex flex-wrap gap-3">
          <InstallButton />
          <PushSubscribeButton />
        </div>

        <div className="mt-12 grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><Share className="h-5 w-5 text-primary" /> iPhone / iPad (Safari)</CardTitle></CardHeader>
            <CardContent>
              <ol className="space-y-5">
                {IOS_STEPS.map((s, i) => (
                  <li key={s.title} className="flex gap-3">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-bold text-primary-foreground">{i + 1}</span>
                    <div><p className="font-semibold">{s.title}</p><p className="text-sm text-muted-foreground">{s.body}</p></div>
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><MoreVertical className="h-5 w-5 text-primary" /> Android (Chrome)</CardTitle></CardHeader>
            <CardContent>
              <ol className="space-y-5">
                {ANDROID_STEPS.map((s, i) => (
                  <li key={s.title} className="flex gap-3">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gold text-sm font-bold text-gold-foreground">{i + 1}</span>
                    <div><p className="font-semibold">{s.title}</p><p className="text-sm text-muted-foreground">{s.body}</p></div>
                  </li>
                ))}
              </ol>
              <p className="mt-6 rounded-lg bg-secondary p-4 text-sm">
                Once installed, fee reminders, absence alerts, announcements and test results arrive
                as push notifications — and the timetable and study material you opened stay readable offline.
              </p>
            </CardContent>
          </Card>
        </div>
      </main>
      <MarketingFooter />
    </div>
  );
}
