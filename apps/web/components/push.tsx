"use client";
import * as React from "react";
import { BellRing, CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/store";

export function PushSubscribeButton() {
  const token = useAuth((s) => s.accessToken);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState(false);

  async function subscribe() {
    if (!token) { toast.error("Log in first, then enable push notifications from your Profile."); return; }
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      toast.error("Push is not supported in this browser. On iPhone, install the app first (iOS 16.4+).");
      return;
    }
    setBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") { toast.error("Notification permission was not granted."); return; }
      const { publicKey } = await api<{ publicKey: string }>("/push/vapid-public-key", { tenant: false });
      const registration = await navigator.serviceWorker.ready;
      const padding = "=".repeat((4 - (publicKey.length % 4)) % 4);
      const base64 = (publicKey + padding).replace(/-/g, "+").replace(/_/g, "/");
      const raw = atob(base64);
      const key = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await api("/push/subscribe", { body: { subscription: subscription.toJSON() } });
      setDone(true);
      toast.success("Push notifications enabled on this device");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not enable push notifications");
    } finally { setBusy(false); }
  }

  return (
    <Button onClick={subscribe} loading={busy} disabled={done} variant={done ? "secondary" : "default"}>
      {done ? <CheckCircle2 /> : <BellRing />}
      {done ? "Push enabled on this device" : "Enable push notifications"}
    </Button>
  );
}

