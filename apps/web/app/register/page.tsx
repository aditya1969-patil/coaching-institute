import type { Metadata } from "next";
import { RegisterForm } from "./register-form";

export const metadata: Metadata = {
  title: "Create your account",
  description: "Create your ApexLearn account and set up your coaching institute in two minutes. Free up to 50 students.",
};

// Static shell (SSG) + client form island.
export default function RegisterPage() {
  return <RegisterForm />;
}
