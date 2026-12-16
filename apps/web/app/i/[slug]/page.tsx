import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { BookOpen, GraduationCap, IndianRupee, Mail, MapPin, Phone } from "lucide-react";
import { MarketingFooter, MarketingHeader } from "@/components/marketing";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { asServerList, serverFetchResult } from "@/lib/server-api";
import { inr } from "@/lib/utils";
import type { Institute } from "@/lib/types";
import { EnquiryForm } from "./enquiry-form";

interface Course { id: string; name: string; description?: string | null; fee?: number | null; duration?: string | null }
interface PublicData { institute: Institute; courses?: Course[] }

// ISR: prerendered, refreshed at most every 60s. The enquiry form is a
// client island; everything else is server-rendered HTML (SEO + instant
// first paint, no client fetch waterfall).
export const revalidate = 60;

// Prerender the demo institute at build time. If the API is down during the
// build the page still prerenders (fallback below) and ISR fills in the real
// content within a minute of the API coming up — the build never fails.
// Other slugs are generated on first request (dynamicParams default).
export function generateStaticParams() {
  return [{ slug: "apex-academy" }];
}

async function loadInstitute(slug: string) {
  return serverFetchResult<PublicData>(`/public/institutes/${encodeURIComponent(slug)}`, {
    revalidate: 60,
  });
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const { data } = await loadInstitute(slug);
  const institute = data?.institute;
  if (!institute) return { title: "Institute" };
  return {
    title: institute.name,
    description:
      (institute as { tagline?: string | null }).tagline ??
      institute.description ??
      `${institute.name}${institute.city ? `, ${institute.city}` : ""} — courses, fees and admissions enquiry.`,
  };
}

export default async function PublicInstitutePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { status, data } = await loadInstitute(slug);
  if (status === 404) notFound();
  const institute = data?.institute;
  const courses = asServerList<Course>(data?.courses ?? []);

  return (
    <div className="min-h-screen">
      <MarketingHeader />
      <main className="mx-auto max-w-7xl px-4 py-12 sm:px-6">
        {!institute ? (
          <div className="mx-auto max-w-lg rounded-xl border border-dashed py-14 text-center">
            <p className="font-semibold">This institute page is temporarily unavailable</p>
            <p className="mt-1 px-4 text-sm text-muted-foreground">
              We could not load it just now. Please try again in a minute, or explore the demo institute.
            </p>
            <Button className="mt-4" asChild><Link href="/i/apex-academy">See Apex Academy demo</Link></Button>
          </div>
        ) : (
          <>
            <section className="rounded-3xl bg-gradient-to-br from-[#4338CA] to-[#312E81] px-6 py-12 text-white sm:px-10">
              <Badge variant="gold" className="mb-4"><GraduationCap className="mr-1 h-3.5 w-3.5" /> Admissions open</Badge>
              <h1 className="text-4xl font-extrabold tracking-tight">{institute.name}</h1>
              <p className="mt-3 max-w-2xl text-indigo-200">
                {(institute as { tagline?: string | null }).tagline ?? institute.description ?? "Focused coaching for JEE, NEET and Foundation with small batches, weekly tests with ranks, and complete parent updates."}
              </p>
              <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-sm text-indigo-100">
                {institute.city ? <span className="inline-flex items-center gap-1.5"><MapPin className="h-4 w-4" /> {institute.city}</span> : null}
                {institute.phone ? <span className="inline-flex items-center gap-1.5"><Phone className="h-4 w-4" /> {institute.phone}</span> : null}
                {institute.email ? <span className="inline-flex items-center gap-1.5"><Mail className="h-4 w-4" /> {institute.email}</span> : null}
              </div>
            </section>

            <div className="mt-12 grid gap-10 lg:grid-cols-3">
              <section className="lg:col-span-2">
                <h2 className="text-2xl font-bold tracking-tight">Courses offered</h2>
                {courses.length === 0 ? (
                  <div className="mt-6 rounded-xl border border-dashed py-14 text-center">
                    <p className="font-semibold">Courses coming soon</p>
                    <p className="mt-1 text-sm text-muted-foreground">Send an enquiry and the institute will share course details with you.</p>
                  </div>
                ) : (
                  <div className="mt-6 grid gap-5 sm:grid-cols-2">
                    {courses.map((c) => (
                      <Card key={c.id} className="transition-shadow hover:shadow-md">
                        <CardHeader>
                          <BookOpen className="mb-2 h-7 w-7 text-primary" />
                          <CardTitle>{c.name}</CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-2 text-sm text-muted-foreground">
                          {c.description ? <p>{c.description}</p> : null}
                          <div className="flex flex-wrap gap-2 pt-1">
                            {c.duration ? <Badge variant="secondary">{c.duration}</Badge> : null}
                            {c.fee ? <Badge variant="gold"><IndianRupee className="h-3 w-3" /> {inr(c.fee)}</Badge> : null}
                          </div>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                )}
                <p className="mt-8 text-sm text-muted-foreground">
                  Already a student or parent here? <Link href="/login" className="font-semibold text-primary hover:underline">Log in to your workspace</Link>
                </p>
              </section>

              <section>
                <Card className="sticky top-24 shadow-md">
                  <CardHeader><CardTitle>Enquire now</CardTitle></CardHeader>
                  <CardContent>
                    <EnquiryForm slug={slug} instituteName={institute.name} courses={courses} />
                  </CardContent>
                </Card>
              </section>
            </div>
          </>
        )}
      </main>
      <MarketingFooter />
    </div>
  );
}
