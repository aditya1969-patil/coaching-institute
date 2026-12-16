"use client";
import * as React from "react";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { CheckCircle2 } from "lucide-react";
import { Field, SelectField } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/api";

const schema = z.object({
  name: z.string().min(2, "Enter the student's name"),
  phone: z.string().min(10, "Enter a valid 10-digit phone number"),
  email: z.email("Enter a valid email").optional().or(z.literal("")),
  courseId: z.string().optional(),
  message: z.string().max(1000).optional(),
});
type Values = z.infer<typeof schema>;

/** Client island: enquiry form on the otherwise ISR-rendered institute page. */
export function EnquiryForm({
  slug,
  instituteName,
  courses,
}: {
  slug: string;
  instituteName: string;
  courses: { id: string; name: string }[];
}) {
  const [busy, setBusy] = React.useState(false);
  const [sent, setSent] = React.useState(false);
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: "", phone: "", email: "", courseId: "", message: "" },
  });
  const courseId = useWatch({ control: form.control, name: "courseId" });

  async function onSubmit(values: Values) {
    setBusy(true);
    try {
      await api(`/public/institutes/${slug}/enquiries`, {
        body: { ...values, email: values.email || undefined, courseId: values.courseId || undefined },
        tenant: false,
      });
      setSent(true);
      toast.success("Enquiry sent. The institute will call you shortly.");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not send your enquiry");
    } finally { setBusy(false); }
  }

  if (sent) {
    return (
      <div className="flex flex-col items-center py-6 text-center">
        <CheckCircle2 className="mb-3 h-12 w-12 text-success" />
        <p className="font-semibold">Enquiry received</p>
        <p className="mt-1 text-sm text-muted-foreground">{instituteName} will call you to discuss batches and fees.</p>
      </div>
    );
  }

  return (
    <form method="post" onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
      <Field label="Student name" error={form.formState.errors.name?.message}>
        <Input placeholder="Full name" autoComplete="name" {...form.register("name")} />
      </Field>
      <Field label="Phone (WhatsApp)" error={form.formState.errors.phone?.message}>
        <Input placeholder="98XXXXXXXX" inputMode="tel" autoComplete="tel" {...form.register("phone")} />
      </Field>
      <Field label="Email (optional)" error={form.formState.errors.email?.message}>
        <Input type="email" placeholder="you@example.com" autoComplete="email" {...form.register("email")} />
      </Field>
      <Field label="Interested course">
        <SelectField value={courseId ?? ""} onChange={(v) => form.setValue("courseId", v)}
          placeholder="Select a course"
          options={courses.map((c) => ({ value: c.id, label: c.name }))} />
      </Field>
      <Field label="Message (optional)">
        <Textarea placeholder="Class, school, target exam, preferred batch timing…" {...form.register("message")} />
      </Field>
      <Button type="submit" className="w-full" variant="gold" loading={busy}>Request a callback</Button>
    </form>
  );
}
