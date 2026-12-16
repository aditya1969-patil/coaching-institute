"use client";
import * as React from "react";
import { toast } from "sonner";
import { Copy, KeyRound, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export interface OneTimeCredentials {
  loginEmail: string;
  temporaryPassword: string;
  generatedLogin?: boolean;
}
export interface AdmissionResult {
  credentials?: OneTimeCredentials | null;
  parentCredentials?: OneTimeCredentials | null;
}
export const hasCredentials = (r: AdmissionResult | null | undefined) =>
  Boolean(r?.credentials || r?.parentCredentials);

function CredentialRow({ label, cred }: { label: string; cred: OneTimeCredentials }) {
  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${what} copied`);
    } catch {
      toast.error("Copy failed — select the text and copy it manually.");
    }
  }
  return (
    <div className="space-y-2 rounded-xl border p-4">
      <p className="flex items-center gap-2 text-sm font-semibold">
        <KeyRound className="h-4 w-4 text-primary" /> {label}
        {cred.generatedLogin ? (
          <span className="text-xs font-normal text-muted-foreground">(generated login — no email was given)</span>
        ) : null}
      </p>
      {([
        ["Login email / ID", cred.loginEmail],
        ["Temporary password", cred.temporaryPassword],
      ] as const).map(([what, value]) => (
        <div key={what} className="flex items-center gap-2">
          <Input readOnly value={value} aria-label={what} className="font-mono text-sm"
            onFocus={(e) => e.target.select()} />
          <Button type="button" size="sm" variant="outline" onClick={() => copy(value, what)}>
            <Copy /> Copy
          </Button>
        </div>
      ))}
    </div>
  );
}

/**
 * One-time credential handover after admission. The API returns temporary
 * passwords exactly once; they are kept only in this dialog's memory, never
 * stored (no localStorage/state persistence), and are gone when it closes.
 */
export function CredentialsDialog({ result, onClose }: {
  result: AdmissionResult | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={hasCredentials(result)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Login credentials — shown only once</DialogTitle>
          <DialogDescription>
            Hand these to the student/parent now (in person or on a printed slip).
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <p className="flex gap-2 rounded-lg bg-accent px-3 py-2 text-sm text-accent-foreground">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            This password is not emailed and cannot be shown again. The user must
            change it at first login. Do not share it over insecure channels.
          </p>
          {result?.credentials ? <CredentialRow label="Student login" cred={result.credentials} /> : null}
          {result?.parentCredentials ? <CredentialRow label="Parent login" cred={result.parentCredentials} /> : null}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>I have handed over the credentials</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
