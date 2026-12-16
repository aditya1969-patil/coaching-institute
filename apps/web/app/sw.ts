/// <reference lib="webworker" />
import { defaultCache } from "@serwist/next/worker";
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { Serwist } from "serwist";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}
declare const self: ServiceWorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: defaultCache,
  fallbacks: { entries: [{ url: "/offline", matcher: ({ request }) => request.destination === "document" }] },
});

self.addEventListener("push", (event) => {
  let title = "ApexLearn";
  let body = "You have a new update.";
  let url = "/app/notifications";
  try {
    const data = event.data?.json() as { title?: string; body?: string; url?: string; link?: string };
    title = data.title ?? title;
    body = data.body ?? body;
    url = data.url ?? data.link ?? url;
  } catch { /* keep defaults */ }
  event.waitUntil(
    self.registration.showNotification(title, { body, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", data: { url } }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data as { url?: string })?.url ?? "/app/notifications";
  event.waitUntil(self.clients.openWindow(url));
});

serwist.addEventListeners();
