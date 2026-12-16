import type { NextConfig } from "next";
import withSerwistInit from "@serwist/next";

const withSerwist = withSerwistInit({
  swSrc: "app/sw.ts",
  swDest: "public/sw.js",
  disable: process.env.NODE_ENV === "development",
});

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ["recharts"],
  images: { remotePatterns: [{ protocol: "https", hostname: "**" }] },
  // Allow opening the dev server via 127.0.0.1 (Windows) without Next
  // blocking cross-origin dev resources / HMR.
  allowedDevOrigins: ["127.0.0.1"],
};

export default withSerwist(nextConfig);
