<div align="center">

<img src="docs/assets/readme-hero.svg" alt="শিঘুষ · Shighush — যাচাই, মডারেশন ও জবাবদিহিতার ইঞ্জিন" width="100%" />

# শিঘুষ · Shighush — Backend API

**যাচাই, মডারেশন ও জবাবদিহিতার ইঞ্জিন।**
*The engine of verification, moderation and accountability.*

দুর্নীতি/অনিয়ম রিপোর্টিং প্ল্যাটফর্মের backend API — Express + TypeScript +
MongoDB। নাগরিকের anonymous রিপোর্ট, প্রমাণ, Case ID + Secret Token
ট্র্যাকিং, মডারেশন workflow, প্রতিষ্ঠান/ব্যক্তি registry, এলাকাভিত্তিক
পরিসংখ্যান এবং audit trail — সবকিছু একটাই versioned REST API-তে:
`/api/v1`।

[![Express 4](https://img.shields.io/badge/Express-4-10221e?style=flat-square&logo=express&logoColor=white)](https://expressjs.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-10221e?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose_8-1e6b3a?style=flat-square&logo=mongodb&logoColor=white)](https://mongoosejs.com)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-10221e?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-10-e95132?style=flat-square&logo=pnpm&logoColor=white)](https://pnpm.io)
[![Vitest](https://img.shields.io/badge/tests-48%2F48_passing-1e6b3a?style=flat-square&logo=vitest&logoColor=white)](#testing--verification)
[![License: ISC](https://img.shields.io/badge/license-ISC-a9d86e?style=flat-square&logoColor=10221e)](#license)

[Frontend repo](https://github.com/rakib-hossain32/shighush) ·
[Quick start](#quick-start) ·
[API overview](#api-overview) ·
[Modular structure](#modular-structure) ·
[Deployment](#deployment-vercel--backend-first)

</div>

> **সততার নীতি (honesty policy):** কোনো ভুয়া "live" সংখ্যা নয়, কোনো
> default credential নয়, কোনো fallback secret নয়। Email provider
> configured না থাকলে mail-এর অবস্থা সৎভাবে `not_configured` — fake
> success কখনো নয়। Database down থাকলে readiness endpoint 503 দেয়,
> মিথ্যা "healthy" নয়।

---

## কেন এই backend · What it does

| ক্ষেত্র | বিবরণ |
|---|---|
| **Anonymous reporting** | অ্যাকাউন্ট ছাড়া রিপোর্ট; Bengali Case ID (`শি-০০০১`), Secret Token শুধু SHA-256 hash হিসেবে সংরক্ষিত |
| **Moderation workflow** | Status state machine, moderator assignment, PII redaction, verification level |
| **Evidence** | ছবি/ডকুমেন্ট/অডিও/ভিডিও upload (সর্বোচ্চ 20/report), controlled download — public static path নেই |
| **Registries** | প্রতিষ্ঠান ও ব্যক্তি-রেকর্ড, candidates/mentions aggregate, institution right-to-reply |
| **Public aggregates** | Published-only statistics ও per-area map counts (`/statistics/areas`) — server-side, কোনো client cap নয় |
| **Appeals & flags** | আপিল/সংশোধন ও flag handling, assignment scope, final-state lock |
| **Staff security** | JWT + DB-fresh role check, `tokenVersion` revocation, capability-based RBAC |
| **Audit trail** | প্রতিটি সংবেদনশীল admin action-এর audit log |

---

## Architecture

```mermaid
flowchart LR
    FE["Shighush Frontend<br/>Next.js 16 (server-side calls)"]
    Direct["Direct API clients<br/>(staff tools / curl)"]

    subgraph BE["Shighush Backend — Express 4 + TypeScript (this repo)"]
        MW["Middleware<br/>helmet · CORS allowlist · rate limit<br/>request-id · client identity"]
        Routes["routes.ts<br/>mounts module routers under /api/v1"]
        subgraph Modules["src/modules — one folder per feature"]
            Reports["reports"]
            Evidence["evidence"]
            Institutions["institutions"]
            People["people"]
            Appeals["appeals · flags"]
            Stats["statistics"]
            Auth["auth · users · admin"]
        end
        Shared["src/shared<br/>config · http · domain · lib"]
        MW --> Routes --> Modules
        Modules --> Shared
    end

    DB[("MongoDB<br/>Mongoose 8")]
    Cloud["Cloudinary<br/>(evidence, production)"]
    Mail["Resend / SMTP<br/>(notifications)"]

    FE -->|"JWT / X-Report-Token<br/>+ trusted-proxy headers"| MW
    Direct --> MW
    Modules --> DB
    Evidence --> Cloud
    Modules --> Mail
```

### Modular structure

Feature-modular: প্রতিটি feature-এর routes + controller + service + model
এক ফোল্ডারে; cross-cutting code শুধু `src/shared/`-এ।

```text
src/
├── app.ts            # Express app factory (composition root)
├── server.ts         # local/server entry (api/index.ts on Vercel)
├── routes.ts         # mounts every module router under /api/v1
├── modules/          # routes + controller + service + model together
│   ├── admin/        # dashboard stats, staff users, audit logs
│   ├── appeals/      # appeal create / handle / decide
│   ├── auth/         # login, JWT middleware, password change
│   ├── candidates/   # institution/person candidate aggregates
│   ├── evidence/     # upload, storage (Cloudinary/local), download
│   ├── flags/        # flag create / handle / decide
│   ├── institutions/ # registry, mentions, institution responses
│   ├── notifications/# mail service + notification log
│   ├── people/       # person registry + visibility
│   ├── reports/      # submission, moderation, tracking, timeline
│   ├── statistics/   # public aggregates incl. per-area map counts
│   └── users/        # staff user model/service/validation
├── shared/           # cross-cutting only
│   ├── config/       # env, constants, database
│   ├── domain/       # canonical enums, Bengali status labels
│   ├── errors/       # ApiError
│   ├── http/         # middleware, respond/actor helpers
│   ├── lib/          # pagination, logger, tokens, PII, caseId, …
│   └── types/
└── scripts/          # seed + migrations
api/index.ts          # Vercel serverless entry
tests/                # Vitest + Supertest integration tests
docs/assets/          # this README's banner (code-drawn SVG)
```

**Module rules** (ESLint দিয়ে যেখানে mechanical, সেখানে enforced):

- Business logic per-feature **service**-এ; controller thin — parse,
  delegate, standard envelope-এ respond। Service কখনো Express import করে
  না, `req`/`res` দেখে না; `ActorContext` + typed input নেয়,
  `ServiceResult` ফেরত দেয় (error = `ApiError`)।
- Module নিজের model/routes/validation-এর মালিক। Cross-module প্রয়োজন
  owning module-এর service/model দিয়ে — অন্য module-এর
  controller/routes দিয়ে নয়। `admin` একটি consumer module; `routes.ts`
  ছাড়া কেউ তা import করে না।
- `shared/` কখনো `modules/` import করে না (তাই auth middleware
  `modules/auth`-এ, `AuthUser` type `shared/lib/serviceContext`-এ)।

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20+, pnpm 10 (`packageManager` field) |
| Framework | Express 4, TypeScript (strict, CommonJS build) |
| Database | MongoDB + Mongoose 8 |
| Auth | JWT (`jsonwebtoken`), bcrypt password hashing, capability RBAC |
| Validation | Zod (mandatory report consent সহ) |
| Evidence storage | Cloudinary (production) · local disk (development only) |
| Uploads | Multer |
| Email | Resend **or** SMTP (Nodemailer) — honest `not_configured` state |
| Security | Helmet, CORS allowlist, express-rate-limit, compression |
| Logging | Pino + Morgan (query string/header কখনো log হয় না) |
| Tests | Vitest + Supertest + in-memory MongoDB (48/48) |
| Deployment | Vercel serverless (`api/index.ts`) or any Node host |

---

## Quick start

**Prerequisites:** Node.js 20+, pnpm 10, MongoDB (local or remote).

```bash
pnpm install
cp .env.example .env   # then fill in the values below
pnpm dev               # http://localhost:4000
```

### First Admin — no default credentials

কোনো default credential নেই। Environment variable দিয়ে প্রথম Admin তৈরি
করুন (strong password: 12+ chars, upper/lower case, digit, symbol):

```bash
SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='…' pnpm seed:admin
```

Sample-data seed (`pnpm seed`) users/institutions/reports মুছে ফেলে বলে
`SEED_CONFIRM_WIPE=DELETE_ALL_DATA` লাগে; production-এ আরও
`ALLOW_PRODUCTION_SEED=true`। Optional moderator:
`SEED_MODERATOR_EMAIL` / `SEED_MODERATOR_PASSWORD`। আগে প্রকাশিত/default
password থাকলে তা compromised ধরে rotate করুন।

### Environment variables

Names only — real values live in `.env` / the hosting platform, never in
git. Full commented list: `.env.example`.

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV` | yes | `development` / `production` / `test` |
| `PORT` · `HOST` | no | Default `4000` / `localhost` |
| `CLIENT_URL` · `FRONTEND_URL` | production | CORS browser-origin allowlist (comma-separated) |
| `TRUST_PROXY` | production | `1` behind Vercel/a trusted proxy, else `false` |
| `LOG_LEVEL` | no | Pino log level |
| `JWT_SECRET` | **yes** | 32+ random chars, **identical** to the frontend's; server refuses to start without it — no fallback |
| `JWT_EXPIRES_IN` | no | Default `1d` |
| `MONGODB_URI` | **yes** | MongoDB connection string |
| `MONGODB_MAX_POOL_SIZE` · `MONGODB_*_TIMEOUT_MS` | no | Serverless-safe pool/timeout tuning (bounded) |
| `CLOUDINARY_URL` | production | Evidence storage; empty = local disk (development only) |
| `SEED_ADMIN_*` · `SEED_MODERATOR_*` | seed only | First staff accounts; no defaults exist |
| `ALLOW_PRODUCTION_SEED` · `SEED_CONFIRM_WIPE` | seed only | Seed safety guards |
| `TRUSTED_PROXY_SECRET` | recommended | Identical on the frontend server; honours forwarded visitor IP for per-visitor rate limits |
| `RESEND_API_KEY` **or** `SMTP_HOST/PORT/SECURE/USER/PASS` | email | Configure one provider, else mail is honestly `not_configured` |
| `FROM_EMAIL` · `ADMIN_EMAIL` | email | Sender + staff alert recipient |
| `RATE_LIMIT_DISABLED` | test only | Ignored when `NODE_ENV=production` |

### Scripts

```bash
pnpm dev                  # development server (tsx watch)
pnpm build                # production build (tsc + tsc-alias)
pnpm start                # serve dist/server.js
pnpm typecheck            # tsc --noEmit (src, api, tests)
pnpm lint                 # eslint
pnpm test                 # vitest integration tests (in-memory MongoDB)
pnpm seed                 # sample data (guarded wipe)
pnpm seed:admin           # first Admin from SEED_ADMIN_* env
pnpm migrate:secret-tokens  # hash legacy plaintext secret tokens
pnpm migrate:phase3       # Phase 3 indexes/backfills
pnpm backfill:phase2      # institution links/counters (dry-run; --apply to write)
```

---

## API overview

Base: `/api/v1`. Success: `{ success:true, data, meta? }` · Error:
`{ success:false, message (বাংলা), error:{ code, message, details? },
requestId }`. List meta: `{ page, limit, total, totalPages }`.

### Public — জনসাধারণ (no auth)

| Method & path | বিবরণ |
|---|---|
| `GET /health/live` | Liveness only; MongoDB ছোঁয় না |
| `GET /health/ready` · `GET /health` | Readiness — MongoDB ping সফল হলেই 200, নইলে 503 |
| `POST /reports` | রিপোর্ট জমা (`truthAcknowledged` + `policyAcknowledged` বাধ্যতামূলক) |
| `GET /reports` | প্রকাশিত রিপোর্টের তালিকা |
| `GET /reports/case/:caseId` | Case ID দিয়ে রিপোর্ট |
| `GET /reports/track/:caseId` | কেস ট্র্যাকিং — `X-Report-Token` header (query token নয়) |
| `GET /institutions` · `GET /institutions/:slug` | প্রতিষ্ঠান registry ও প্রোফাইল — live counts + `metrics` (byCategory/byStatus/byVerification, টাকা requested/paid আলাদা + median, evidence/response rate, recent-90, trend); detail-এ published `responses` |
| `GET /institutions/mentions` | Public mentions aggregate (published only) |
| `GET /people` · `GET /people/:slug` | ব্যক্তি-রেকর্ড (published only) — `institution {id,nameBn,slug}`; detail-এ `metrics` + `reportsMeta` |
| `GET /statistics` | Published-ever (published+resolved) aggregates — period-aware trend, mentioned-institution count, টাকা split/median/সঠিক গড়, byStatus, previousPeriod |
| `GET /statistics/areas` | Per-area map aggregation — ১৯ canonical এলাকা zero-filled, non-canonical রিপোর্ট `unknown` bucket-এ (rawAreas সহ), টাকা/যাচাই/প্রমাণ/response টাইল ডেটা |
| `GET /reports/:id/institution-responses` | Institution right-to-reply (public) |
| `POST /appeals` | আপিল জমা (rate-limited) |
| `POST /flags` | Flag জমা (rate-limited) |

### Evidence — staff JWT **or** reporter `X-Report-Token`

| Method & path | বিবরণ |
|---|---|
| `POST /reports/:reportId/evidence` | প্রমাণ upload (সর্বোচ্চ 20/report) |
| `GET /reports/:reportId/evidence` | Paginated evidence list |
| `GET /evidence/:id/download` | Controlled download — public static path নেই |
| `PATCH /evidence/:id/verify` | Verify evidence (staff) |
| `DELETE /evidence/:id` | Delete evidence (Admin) |

### Staff — Admin / Moderator (JWT)

| Method & path | বিবরণ |
|---|---|
| `POST /auth/login` · `GET /auth/me` | Login · DB-fresh profile |
| `POST /auth/logout` · `PATCH /auth/password` | Token revocation · password change (fresh token) |
| `PATCH /reports/:id/status` | Moderation decision (institution link সহ) |
| `POST /reports/:id/assign` | Moderator assign (Admin) |
| `PATCH /reports/:id/redact` | PII redaction |
| `POST /reports/:id/institution-responses` | Institution reply record |
| `PATCH /institution-responses/:id` | Reply hide/publish/verify |
| `GET /appeals` · `GET /appeals/:id` · `PATCH /appeals/:id/status` | Appeal handling (assignment scope) |
| `GET /flags` · `GET /flags/:id` · `PATCH /flags/:id/status` | Flag handling (assignment scope) |
| `GET /institutions/candidates` · `POST/PATCH/DELETE /institutions…` | Registry management (Admin) |
| `GET /people/candidates` · `POST /people` · `PATCH /people/:id/visibility` | Person registry (Admin) |
| `GET /admin/stats` | Dashboard statistics (Moderator-scoped) |
| `GET/POST /admin/users` · `PATCH /admin/users/:id/role` · `…/active` | Staff users (Admin; revokes tokens) |
| `GET /admin/audit-logs` | Audit trail (Admin) |

> Staff-user management backwards compatibility-র জন্য দুই জায়গায় আছে:
> `/api/v1/users` এবং `/api/v1/admin/users` — দুটোই Admin-guarded।

### Roles & permissions

| Role | Scope |
|---|---|
| **Admin** | সব capability |
| **Moderator** | Assigned/unassigned/published report scope; user management ও audit log নয় |

Moderator + Admin: `report:review`, `report:redact`, `report:publish`,
`flag:handle`, `appeal:handle`, `institution:read`, `person:read`,
`stats:read`। Admin only: `report:remove`, `institution:write`,
`person:write`, `user:read`, `user:write`, `audit:read`,
`settings:write`। Internal field (raw narrative, moderator notes, PII
findings, consent, assignment) শুধু Admin বা assigned/unassigned
moderator দেখতে পায়।

### Domain notes

- **Report:** category `bribery｜extortion｜service_denial｜harassment｜
  abuse_of_power｜procurement_irregularity｜fraud｜other`; status
  `received → submitted → needs_info / under_review / awaiting_redaction
  → published / rejected / archived`, published থেকে Admin decision-এ
  `resolved / archived / removed`; terminal status আর বদলায় না।
  Verification: `unverified｜evidence_attached｜corroborated｜
  official_record` (শেষটির জন্য verified evidence লাগে)।
- **Appeal:** reason `incorrect_info｜privacy_risk｜institution_response｜
  other`, status `received｜in_review｜upheld｜rejected`; report প্রতি
  একটি active appeal (DB partial unique index); upheld হলে default
  `reportAction: remove`।
- **Flag:** reason `privacy_leak｜misinformation｜threat｜harassment｜
  copyright｜other`, status `open｜reviewed｜actioned｜dismissed`;
  actioned হলে privacy leak-এ `remove`, নইলে `redact_review`।
- **Person:** `nameVisibility: hidden｜published｜redacted`
  (hidden/redacted Admin-only); নাম matching-এ Bengali honorific
  normalise হয়।
- **NotificationLog:** প্রতিটি mail attempt — `sent｜failed｜
  not_configured｜skipped_no_recipient`।

---

## Security notes

- **No fallback secret:** `JWT_SECRET` (32+ chars) না থাকলে server start
  হয় না। প্রতিটি authenticated request-এ user DB থেকে re-check হয়;
  logout/password/role change/deactivation-এ `tokenVersion` বেড়ে পুরনো
  token বাতিল হয়।
- **Secret tokens hashed:** reporter token শুধু SHA-256 hash হিসেবে থাকে
  (`secretTokenHash`); plaintext একবারই দেখানো হয়। Legacy plaintext
  থাকলে `pnpm migrate:secret-tokens` চালান।
- **Rate limiting:** global 1000/15min per visitor bucket; login
  20/15min (IP+email); appeal/flag 10/hour; track 60/15min; evidence
  upload 60/hour। Frontend server-side call করে বলে আসল visitor IP
  আসে `X-Shighush-Proxy-Secret` + `X-Shighush-Client-IP` header-এ —
  secret timing-safe match না হলে header ignore হয়, spoof করা যায় না।
- **Bounded queries:** list filter whitelisted, object-style query
  injection ignore হয়, regex search escaped, pagination capped।
- **PII detection:** BD phone (`01XXXXXXXXX`), email, NID (10–17 digit),
  passport — auto-flag হয় moderation-এর জন্য।
- **Evidence access control:** staff JWT অথবা reporter token ছাড়া
  download নয়; ফাইল public static path-এ serve হয় না।
- **Request IDs:** নিরাপদ `X-Request-Id` preserve হয়, নইলে UUID;
  response header, error envelope ও access log-এ থাকে — query
  string/header log হয় না।
- **Helmet + CORS allowlist** (`CLIENT_URL`), `x-powered-by` disabled,
  proxy header শুধু `TRUST_PROXY` configured থাকলেই trusted।

---

## Testing & verification

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build
# Vitest + Supertest + in-memory MongoDB — 48/48 integration tests
```

Manual smoke checks:

```bash
curl http://localhost:4000/api/v1/health/live    # liveness (no DB)
curl http://localhost:4000/api/v1/health/ready   # readiness (DB ping)
curl -X POST http://localhost:4000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"<SEED_ADMIN_EMAIL>","password":"<SEED_ADMIN_PASSWORD>"}'
```

A CI workflow exists at `.github/workflows/ci.yml` (frozen pnpm install;
typecheck, lint, test, build on `master`). Confirm it is enabled on
GitHub before relying on it — if the pushing integration lacks workflows
permission, the file must be added once via the GitHub web UI.

---

## Deployment (Vercel) — backend first

Deploy order: **backend first, then frontend** — frontend-এর
`API_BASE_URL` এই backend-এর URL-এর দিকে pointing থাকতে হবে।

1. Set production env: `NODE_ENV=production`, `MONGODB_URI`,
   `JWT_SECRET` (32+ chars, identical on frontend), `CLIENT_URL` /
   `FRONTEND_URL` (CORS allowlist), `TRUST_PROXY=1`,
   `CLOUDINARY_URL` (evidence), `TRUSTED_PROXY_SECRET` (identical on
   frontend), mail provider (`RESEND_API_KEY` or `SMTP_*`) +
   `FROM_EMAIL` / `ADMIN_EMAIL`.
2. Existing database হলে একবার চালান: `pnpm migrate:phase3`,
   প্রয়োজনে `pnpm migrate:secret-tokens` ও
   `pnpm backfill:phase2 --apply`।
3. Deploy (`vercel.json` → `api/index.ts` serverless entry; warm
   invocation-এ MongoDB connection cache reuse হয়)।
4. Verify live: `GET /api/v1/health/live` → 200,
   `GET /api/v1/health/ready` → 200 শুধু MongoDB reachable থাকলে
   (নইলে 503 — সেটাই সৎ আচরণ)।
5. তারপর [frontend](https://github.com/rakib-hossain32/shighush) deploy
   করে live site যাচাই করুন।

বিস্তারিত: [`VERCEL_DEPLOYMENT_GUIDE.md`](VERCEL_DEPLOYMENT_GUIDE.md)।
Vercel ছাড়া যেকোনো Node host-এও চলবে: `pnpm build && pnpm start`।

---

## Roadmap & known limitations

Honest list — যা এখনো হয়নি, তা লুকানো হয়নি:

- **Cloudinary pending:** production evidence upload-এর জন্য
  `CLOUDINARY_URL` এখনো set করা বাকি; set না হলে serverless hosting-এ
  evidence persist হবে না (local disk শুধু development-এর জন্য)।
- **Email pending:** Resend/SMTP configured না হলে notification mail
  `not_configured` হিসেবেই log হয় — পাঠানো হয়েছে বলে দাবি করা হয় না।
- **CI workflow:** `.github/workflows/ci.yml` GitHub web UI দিয়ে একবার
  manual add লাগতে পারে, যদি pushing integration-এর workflows
  permission না থাকে।
- **Legacy migrations:** পুরনো database-এ secret-token/Phase-3 migration
  না চালালে সেই report গুলো token দিয়ে track করা যাবে না।

---

## Contributing

1. Feature-modular structure মেনে চলুন — logic service-এ, controller
   thin, `shared/` থেকে `modules/` import নয়।
2. Input validation Zod দিয়ে; sensitive action-এ audit log।
3. User-facing message Bengali-তে; raw error কখনো client-এ নয়।
4. নতুন endpoint এই README-তে document করুন।
5. Push-এর আগে `pnpm typecheck && pnpm lint && pnpm test && pnpm build`।

## License

ISC (see `package.json`) — built for civic transparency in Bangladesh.
Note: no standalone `LICENSE` file exists in the repo yet.

---

<div align="center">

**শিঘুষ · Shighush** — নাগরিকের কণ্ঠ, জবাবদিহিতার পথ।
*Built for civic transparency in Bangladesh.*

</div>
