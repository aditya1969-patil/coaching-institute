import type { Metadata } from "next";
import { OnboardingForm } from "./onboarding-form";

export const metadata: Metadata = {
  title: "Set up your institute",
  description: "Create your institute workspace on ApexLearn. Free plan: up to 50 students.",
};

// Static shell (SSG) + client form island (needs the signed-in user).
export default function OnboardingPage() {
  return <OnboardingForm />;
}
