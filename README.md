# Coaching Institute Management + LMS

Multi-tenant SaaS that any coaching institute can use: enquiry CRM, admissions,
courses/batches, clash-free timetable, attendance, fee instalments with receipts,
online tests with negative marking and ranks, study material, homework, doubts,
parent portal, realtime notifications, and an installable PWA.

**Stack:** Next.js 16.5 (React 19.3) · NestJS 12 (class-based) · PostgreSQL +
Prisma 7 · Tailwind CSS 4 · TanStack Query · Zustand · Socket.io · Razorpay
(test mode) · EmailJS · Cloudinary · Google OAuth · Serwist PWA with Web Push.
Runs completely free: Vercel (web) + Render (API) + Neon/Supabase (Postgres).

## Run locally (Windows / macOS / Linux)

You need Node.js 20.19+ (LTS recommended) and PostgreSQL. Local PostgreSQL
(port **5432**) works great: create a database named `coaching_institute`,
then set `DATABASE_URL` in `apps/api/.env` to
`postgresql://postgres:<your-password>@localhost:5432/coaching_institute?schema=public`.
A free cloud database (Neon/Supabase) works too — paste its connection string instead.

```powershell
npm install
npm run setup:env
```

`setup:env` creates **and repairs** `apps/api/.env` and `apps/web/.env.local`:
it fixes broken values like `PORT=PORT=4000`, empty/non-numeric `PORT`,
missing/weak/equal `JWT_ACCESS_SECRET` + `JWT_REFRESH_SECRET` (strong,
*different* ones generated, never printed — the API refuses to boot without
them), missing
VAPID keys and `127.0.0.1` URLs (canonicalised to `localhost`), keeps valid
values untouched, saves a `.bak` backup before repairing, and prints a
redacted summary of ports by role. It is safe to re-run any time. The only
value you must check is the PostgreSQL password inside `DATABASE_URL`.

```powershell
npm run db:push
npm run db:seed
npm run dev
```

> **Upgrading an existing database (v2 → v3):** the schema gained unique
> constraints (one test attempt per student per test, unique Razorpay
> order/payment ids, one converted student per enquiry). If `db:push` fails
> with a unique-constraint error, old duplicate test data is in the way.
> Back up first, then remove duplicates keeping the newest row, e.g. in
> pgAdmin/psql:
>
> ```sql
> -- duplicate attempts (keep latest per test+student)
> DELETE FROM "TestAttempt" a USING "TestAttempt" b
> WHERE a."testId" = b."testId" AND a."studentId" = b."studentId"
>   AND a."createdAt" < b."createdAt";
> -- duplicate Razorpay ids from old mock payments (keep first, null the rest)
> UPDATE "Payment" p SET "razorpayPaymentId" = NULL
> WHERE p."razorpayPaymentId" IS NOT NULL AND EXISTS (
>   SELECT 1 FROM "Payment" q WHERE q."razorpayPaymentId" = p."razorpayPaymentId" AND q.id < p.id);
> UPDATE "InstituteSubscription" s SET "razorpayPaymentId" = NULL
> WHERE s."razorpayPaymentId" IS NOT NULL AND EXISTS (
>   SELECT 1 FROM "InstituteSubscription" q WHERE q."razorpayPaymentId" = s."razorpayPaymentId" AND q.id < s.id);
> ```
>
> Then re-run `npm run db:push`. A fresh database needs none of this.

- Web: http://localhost:3000
- API: http://localhost:4000/health · Swagger docs: http://localhost:4000/api/docs
- PostgreSQL: localhost:5432

### Production run (local)

```powershell
npm run build
npm start
```

`npm start` (root `package.json` → `scripts/start.mjs`) runs the production
API (4000) and web (3000) together, prints clear port messages, refuses to
start if a port is already taken (with the Windows command to free it), and
Ctrl+C stops both process trees cleanly. `npm run start:api` /
`npm run start:web` run only one side. For day-to-day development use
`npm run dev` instead.
- Public demo institute page: http://localhost:3000/i/apex-academy

### Demo accounts (seeded, Apex Academy) — manual login only

The seed creates demo users (Owner, Admin, Receptionist, Teacher, Student,
Parent, Super Admin) for local development and client demos. The login page
intentionally has **no demo-accounts section or one-click buttons**, and no
demo passwords are published in the web app or this README: sign in manually
with the demo email/password held by the operator.

The old seeded passwords were previously public, so **change every demo
password in any deployed database** and keep the new credentials private —
removing the buttons only hides the accounts, it does not secure them. The
seed refuses to run in production, so re-seeding cannot recreate the demo
accounts with known passwords or wipe the demo institute.

### Windows note: native packages (why optionalDependencies exist)

Next.js/Tailwind/esbuild ship per-OS native binaries (`@next/swc-*`,
`lightningcss-*`, `@tailwindcss/oxide-*`, `@esbuild/*`). If `package-lock.json`
is generated on Linux, a fresh `npm install` on Windows can miss the Windows
binaries — the dev server then fails to compile/hydrate (pages render but
forms behave like plain HTML). To prevent that, the Windows x64 binaries are
pinned as `optionalDependencies` at exactly the installed versions
(`apps/web/package.json`: `@next/swc-win32-x64-msvc` 16.5.1,
`@tailwindcss/oxide-win32-x64-msvc` 4.3.5, `lightningcss-win32-x64-msvc`
1.33.0; `apps/api/package.json`: `@esbuild/win32-x64` 0.28.2 +
lightningcss, used by tsx/vitest). npm installs only the binary matching
your OS and skips the rest, so Linux/macOS installs are unaffected. When you
upgrade Next/Tailwind/esbuild, bump these pins to the same versions.
If you ever see native-module errors after switching machines, delete
`node_modules` and `apps/web/.next`, then run `npm install` again.
You can open the dev site as `http://localhost:3000` or
`http://127.0.0.1:3000` (both are allowlisted for dev + API CORS).

## Rendering strategy (SSG / ISR / SSR / CSR)

| Route | Strategy | Why |
|---|---|---|
| `/`, `/pricing`, `/pwa-guide`, `/offline` | **SSG** (landing stats ISR 5 min) | Marketing content; prerendered HTML, instant paint, SEO. Build succeeds even if the API is down (stats fall back, ISR fills in later). |
| `/login`, `/register`, `/forgot-password`, `/verify-otp`, `/onboarding`, `/auth/callback` | **SSG shell + client form island** | Static HTML shell; only the form hydrates. |
| `/i/[slug]` (public institute page) | **ISR** (60 s) + enquiry form island | SEO + fresh courses/fees without rebuilding; unknown slug = real 404; API down at build ≠ build failure. |
| `/app/*` layout | **SSR guard** | Server reads the httpOnly session cookie, redirects unauthenticated visitors to `/login` before any HTML is sent, seeds the sidebar. |
| `/app/dashboard` | **SSR + CSR** | Server fetches role-gated dashboard data in parallel and passes it as TanStack Query `initialData` — first paint has real numbers, then realtime/refetch keeps it live. |
| Other `/app/*` screens (fees, tests, timetable, attendance, …) | **CSR** under the SSR shell | Highly interactive/mutating; TanStack Query + Socket.io invalidation, skeleton `loading.tsx`, per-page metadata via segment layouts. |

**Session security:** the access token is kept **in memory only** — it is
never written to `localStorage` (zustand persist stores only user/theme/
institute), and the Google OAuth callback no longer returns `?token=` in the
URL: the API sets httpOnly cookies and redirects to `/auth/callback`, which
establishes the session via `POST /auth/refresh` + `GET /auth/me`. After a
page reload the token is restored from the httpOnly refresh cookie. Uploaded
files are stored as bare authenticated paths (`/api/v1/uploads/<file>`) and
opened with an authenticated fetch (Bearer to blob) or a 1-hour signed URL
(`GET /uploads/:file/sign`); there is no public static `/uploads` route.
Admission returns temporary credentials **once** in the response - the web
shows them in a copy-and-hand-over dialog and never stores them; parent
links stay `PENDING` until the parent accepts on their Profile page, and
students see answer review only after staff closes the test.
Accounts flagged `mustChangePassword` are sent to
`/app/profile?forcePassword=1` to set a new password before using the app.

**Navigation feedback:** a Royal Indigo → Gold progress bar runs on every
route change (link-click interception + pathname completion), and every
`/app/*` segment has a `loading.tsx` skeleton, so navigation never looks
frozen. Dashboard data is SSR-seeded in parallel, charts (Recharts) load as a
lazy chunk after the stat cards paint, and TanStack Query uses a 60s
staleTime with realtime invalidation instead of refetch storms.

**Session cookie bridge / auth BFF:** login, OTP verify, refresh, logout and
change-password go through the same-origin `/api/auth/*` route handler, which
proxies to the API server-to-server and stores the rotated refresh token in a
first-party httpOnly cookie on the web origin (`apex_refresh`, 30 days), plus
the 1 h SSR access cookie (`apex_access`; `apex_institute` remembers the
active tenant). This matters cross-domain (Vercel + Render): browsers may
drop the API's cross-site refresh cookie, which used to log users out on
reload. When the 1 h access cookie lapses, `/app/*` silently restores via the
refresh cookie before deciding to redirect to `/login`. Optional env:
`API_INTERNAL_URL` if the web server should reach the API at a different
address than the browser-facing `NEXT_PUBLIC_API_URL`.

## Optional integrations (all free, app works without them)

| Feature | Env vars (apps/api/.env) | Without keys |
|---|---|---|
| Google login | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | Button returns "not configured" |
| Email (OTP, receipts) | `EMAILJS_SERVICE_ID`, `EMAILJS_PUBLIC_KEY`, `EMAILJS_PRIVATE_KEY`, `EMAILJS_TEMPLATE_OTP`, `EMAILJS_TEMPLATE_GENERIC` | Mail is dropped (masked log line only; OTPs/passwords are never logged) - configure EmailJS to receive OTP/reset mail; seed accounts are pre-verified |
| File uploads | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Files stored in `apps/api/uploads` |
| Payments | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Online payment endpoints return **503** (never mocked); collect fees offline at the desk |
| Push notifications | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Generated by `setup:env` |

Other API env: `TRUST_PROXY` (proxy hops for rate-limit IPs, default `1`;
`false` for direct local runs) and `SWAGGER_ENABLED` (`/api/docs` is off in
production unless set to `true`). See `apps/api/.env.example`.

Google OAuth setup: Google Cloud Console → APIs & Services → Credentials →
OAuth client ID (Web). Authorized redirect URI:
`http://localhost:4000/api/v1/auth/google/callback` (and your Render URL in
production). Paste client ID/secret into `apps/api/.env`.

## Plans and limits

- **Free:** 50 current students per institute; one free institute per owner.
- **Pro:** unlimited students, ₹1,999/month (`PRO_PLAN_PRICE_INR`), 30-day
  period, lazy downgrade on expiry. Existing data is never locked; only new
  admissions over the cap are blocked with an upgrade prompt.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API + web together (development, hot reload) |
| `npm start` | API + web together (production; run `npm run build` first) |
| `npm run start:api` / `npm run start:web` | Only API (4000) / only web (3000), production |
| `npm run build` | Shared → API → web production builds |
| `npm run typecheck` / `npm run lint` | TypeScript / ESLint (only linter) |
| `npm test` | API unit tests (mocked Prisma, no DB needed) |
| `npm run db:push` / `npm run db:seed` | Sync schema / seed demo data |
| `npm run setup:env` | Create/repair env files + generate secrets (safe to re-run) |

## Deployment (free)

1. **Database:** Neon free Postgres → copy `DATABASE_URL`.
2. **API on Render:** push repo to GitHub → Render → New → Blueprint (reads
   `render.yaml`). Fill env vars when prompted: `DATABASE_URL`, `CLIENT_URL`
   (your Vercel URL, set after step 3), plus any optional keys above.
   Build uses `npm ci --include=dev` because TypeScript types are dev
   dependencies. The Render start command runs `prisma db push` before
   starting the server, so additive schema changes apply automatically on
   deploy (a destructive change fails the deploy rather than wiping data).
   After first deploy, run the seed once from your machine with the
   production `DATABASE_URL`:
   `npm run db:seed`.
3. **Web on Vercel:** Import repo, Root Directory `apps/web`, env
   `NEXT_PUBLIC_API_URL=https://<your-api>.onrender.com/api/v1` and
   `NEXT_PUBLIC_SOCKET_URL=https://<your-api>.onrender.com`.
4. Set Render `CLIENT_URL` to the Vercel origin (no trailing slash), redeploy.
5. Optional: Razorpay webhook → `https://<your-api>.onrender.com/api/v1/billing/webhook`,
   put its secret in `RAZORPAY_WEBHOOK_SECRET`.

Note: Render free tier sleeps after ~15 min idle; first request takes ~50s.

## Project structure

```
apps/web        Next.js app (public site, role dashboards, PWA)
apps/api        NestJS API (modules per domain, Prisma schema + seed)
packages/shared Shared enums/types (@coaching/shared)
scripts/        setup-env, dev runner
render.yaml     Render Blueprint for the API
```

See `ARCHITECTURE.md` for design decisions and `INTERVIEW_NOTES.md` for the
project pitch and likely interview questions.

## Dependency notes

Latest stable versions, pinned by `package-lock.json`. Two deliberate holds:
Prisma **7.10.1** (Prisma 8 is still a release candidate on npm `latest`) and
TypeScript **6.0.3** (TS 7 not yet verified across the Next/Nest/ESLint
toolchain). Everything else tracks latest stable.
