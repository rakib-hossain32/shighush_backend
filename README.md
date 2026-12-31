# Shighush (শিঘুষ) - Backend API

🇧🇩 **দুর্নীতি ও অনিয়ম রিপোর্টিং প্ল্যাটফর্ম** - Backend API Server

Express + TypeScript + MongoDB backend for civic accountability and transparency.

## 🚀 Quick Start

### Prerequisites
- Node.js 20+ and pnpm 10 (`packageManager` field)
- MongoDB (running locally or remote)
- Git

### Installation

```bash
# Navigate to backend directory
cd shighush_backend

# Install dependencies
pnpm install

# Copy environment file
cp .env.example .env

# Edit .env with your settings
# Update MONGODB_URI, JWT_SECRET, etc.

# Start MongoDB (if local)
mongod

# Seed database with sample data
pnpm seed

# Start development server
pnpm dev
```

Server will run on **http://localhost:4000**

## 📋 First Admin (no default credentials)

There are **no default credentials**. Create the first Admin from
environment variables (strong password: 12+ characters with upper/lower
case, a digit and a symbol):

```bash
SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='<strong-password>' pnpm seed:admin
```

The sample-data seed (`pnpm seed`) additionally requires
`SEED_CONFIRM_WIPE=DELETE_ALL_DATA` because it wipes users, institutions
and reports; in production it also requires `ALLOW_PRODUCTION_SEED=true`.
Optional moderator: `SEED_MODERATOR_EMAIL` / `SEED_MODERATOR_PASSWORD`.
Any previously published/default passwords must be rotated — treat them as
compromised.

## 🏗️ Architecture

```
src/
├── config/           # Configuration files (constants, database)
├── controllers/      # Route handlers & business logic
├── middlewares/      # Express middlewares (auth, upload, rate-limit)
├── models/           # MongoDB/Mongoose models
├── routes/           # API route definitions
├── scripts/          # Utility scripts (seed, migration)
├── services/         # External services (email)
├── types/            # TypeScript type definitions
└── utils/            # Helper utilities (PII detection, case ID)
```

## 🔐 Authentication & Authorization

### JWT-Based Auth
- Login with email/password → returns JWT token
- Token expires in 1 day by default (`JWT_EXPIRES_IN`). `JWT_SECRET` is required (32+ random characters, identical on the frontend); the server refuses to start without it — there is no fallback secret.
- Include token in `Authorization: Bearer <token>` header
- Every authenticated request re-checks the user in MongoDB. Deleted or
  deactivated users, role changes, logout and password changes therefore
  invalidate previously issued tokens (`tokenVersion` revocation).
- `GET /api/v1/auth/me` returns the DB-fresh profile; `POST
  /api/v1/auth/logout` revokes all issued tokens; `PATCH
  /api/v1/auth/password` verifies the current password, revokes old tokens
  and returns a fresh token.

### Roles & Permissions

| Role | Permissions |
|------|-------------|
| **Admin** | All permissions (full access) |
| **Moderator** | Assigned/unassigned/published report read scope; cannot manage users or view audit logs |

### Permission List (capabilities; Moderator gets the first group)
- Moderator + Admin: `report:review`, `report:redact`, `report:publish`,
  `flag:handle`, `appeal:handle`, `institution:read`, `person:read`,
  `stats:read`
- Admin only: `report:remove`, `institution:write`, `person:write`,
  `user:read`, `user:write`, `audit:read`, `settings:write`

There is no `report:read` capability. Institution/person **candidates**
endpoints require `institution:write` / `person:write`, so they are
Admin-only; institution **mentions** is public and published-only.

Moderator report reads are scoped to reports **assigned to that moderator,
unassigned reports, and published reports**. Another moderator's unpublished
report is not returned by list/detail/case endpoints. Internal fields (raw
narrative, moderator notes, PII findings, consent and assignment details) are
visible only to an Admin or to the assigned/unassigned moderator; a published
report read by another moderator is public-shaped. Appeal and flag handling
uses the same assignment scope. Hidden/redacted people are Admin-only.
Institution-response `contactEmail` is visible only to an Admin or the
assigned moderator.

## 📡 API Endpoints

### Public Endpoints (No Auth Required)

#### Health Check
```
GET /api/v1/health/live   # Liveness only; never touches MongoDB
GET /api/v1/health/ready  # 200 only when MongoDB answers a ping; otherwise 503
GET /api/v1/health        # Readiness (same as /health/ready)
```

The root `/` response is service information with `status: "ok"`; it does not
claim database health. Use `/health/live` for process liveness and
`/health/ready` (or `/health`) for traffic readiness.

#### Reports
```
POST   /api/v1/reports              # Create report; truthAcknowledged=true and
                                    # policyAcknowledged=true are mandatory
GET    /api/v1/reports              # List reports (published only for public)
GET    /api/v1/reports/:id          # Get report by id or caseId (slug)
GET    /api/v1/reports/case/:caseId # Get report by case ID
```

#### Institutions
```
GET    /api/v1/institutions          # List institutions (live published counts)
GET    /api/v1/institutions/mentions # Public mentions (published reports only)
GET    /api/v1/institutions/:slug    # Detail + recentReports (published, linked)
GET    /api/v1/reports/:id/institution-responses  # Institution right-to-reply (public)
```

#### People
```
GET    /api/v1/people               # List people (published only)
GET    /api/v1/people/:slug         # Get person by slug
```

#### Appeals
```
POST   /api/v1/appeals              # Create appeal (published reports; rate-limited)
```

#### Flags
```
POST   /api/v1/flags                # Flag a published report (reportSlug or reportId; rate-limited)
```

#### Case tracking & statistics
```
GET    /api/v1/reports/track/:caseId  # Header: X-Report-Token: <secret token>
                                      # (query-param tokens are NOT accepted)
GET    /api/v1/statistics             # Published aggregates for public/Moderator;
                                      # ?scope=all and byAccused are Admin-only
```

#### Evidence (staff JWT, or reporter secret token via X-Report-Token header)
```
POST   /api/v1/reports/:reportId/evidence    # Upload evidence (auth required; max 20/report)
GET    /api/v1/reports/:reportId/evidence    # Paginated evidence list (auth required)
GET    /api/v1/evidence/:id/download         # Controlled download (auth required)
```

### Protected Endpoints (Auth Required)

#### Authentication
```
POST   /api/v1/auth/login           # Login
GET    /api/v1/auth/me              # DB-fresh current staff profile
POST   /api/v1/auth/logout          # Revoke all tokens for this user
PATCH  /api/v1/auth/password        # Change password; returns a fresh token
```

#### Reports (Admin/Moderator)
```
PATCH  /api/v1/reports/:id/status   # Moderation decision (may also link institutionId/institutionSlug)
POST   /api/v1/reports/:id/assign   # Assign moderator (Admin)
PATCH  /api/v1/reports/:id/redact   # Redact PII (assigned Moderator/Admin; safe response)
POST   /api/v1/reports/:id/institution-responses  # Record institution reply (assigned scope)
PATCH  /api/v1/institution-responses/:id          # Hide/publish/verify a reply (appeal:handle)
```

#### Institutions (Admin Only)
```
GET    /api/v1/institutions/candidates  # Unmatched institution names (Admin only)
POST   /api/v1/institutions          # Create institution
PATCH  /api/v1/institutions/:id      # Update institution
DELETE /api/v1/institutions/:id      # Delete institution
```

#### Appeals (Admin/Moderator)
```
GET    /api/v1/appeals               # List appeals (Moderator: assignment scope)
GET    /api/v1/appeals/:id           # Get appeal details (same scope)
PATCH  /api/v1/appeals/:id/status    # Decide appeal; final states cannot change
```

#### Flags (Admin/Moderator)
```
GET    /api/v1/flags                 # List flags (Moderator: assignment scope)
GET    /api/v1/flags/:id             # Get flag details (same scope)
PATCH  /api/v1/flags/:id/status      # Decide flag; final states cannot change
```

#### People (Admin Only)
```
GET    /api/v1/people/candidates     # Unmatched accused names (Admin only)
POST   /api/v1/people                # Create person
PATCH  /api/v1/people/:id/visibility # Update visibility
```

#### Evidence (Admin/Moderator)
```
PATCH  /api/v1/evidence/:id/verify   # Verify evidence
DELETE /api/v1/evidence/:id          # Delete evidence (Admin only)
```

#### Admin Dashboard
```
GET    /api/v1/admin/stats           # Dashboard statistics (stats:read; scoped for Moderator)
GET    /api/v1/admin/users           # List users (Admin only)
POST   /api/v1/admin/users           # Create user (Admin only)
PATCH  /api/v1/admin/users/:id/role  # Update role; revokes old tokens (Admin only)
PATCH  /api/v1/admin/users/:id/active # Activate/deactivate; revokes tokens (Admin only)
GET    /api/v1/admin/audit-logs      # View audit logs (Admin only)
```

## 📊 Data Models

### Report
- `caseId`: Unique Bengali ID (শি-০০০১)
- `category`: bribery, extortion, service_denial, harassment, abuse_of_power,
  procurement_irregularity, fraud, other
- `status`: received, submitted, needs_info, under_review, awaiting_redaction,
  published, rejected, archived, removed, resolved
- `verificationLevel`: unverified, evidence_attached, corroborated, official_record
- `institutionId`: registry link, resolved at submit (id → slug → exact unique
  name) or by staff at decision time; `statusHistory` records real status
  events and drives the public/track timeline
- `piiFindings`: Auto-detected PII labels (phone, email, NID)
- `consent`: mandatory submission acknowledgements
  (`truthAcknowledged`, `policyAcknowledged`, optional `policyVersion`,
  server-set `acknowledgedAt`); internal only, never returned publicly.
  **Frontend clients must send both acknowledgement fields as literal
  `true`, otherwise report submission returns HTTP 400.**
- Moderation state machine: active statuses (`received`, `submitted`,
  `needs_info`, `under_review`, `awaiting_redaction`) can move to
  `under_review`, `needs_info`, `awaiting_redaction`, `published`,
  `rejected` or `archived`; `published` can move only by Admin decision to
  `resolved`, `archived` or `removed`; terminal statuses do not transition.
  Decisions include `request_info`, `await_redaction`, `archive` and
  `resolve`. `evidence_attached` requires evidence and `official_record`
  requires verified evidence.

### Institution
- `slug`: URL-friendly identifier
- `nameBn`: Name in Bengali
- `category`: Type of institution
- `reportCount` / `verifiedReportCount`: published linked reports (aggregated
  live on read; stored counters recomputed on change and by the backfill)

### Appeal
- `reportId` + `caseId`: the published report being appealed
- `reason` (canonical): incorrect_info, privacy_risk, institution_response, other
- `status` (canonical): received, in_review, upheld, rejected
- `contactEmail`: optional, stored for the decision notification (staff surface)
- Only one active appeal (`received` or `in_review`) may exist per report;
  the partial unique index enforces this at the database level. Final
  `upheld`/`rejected` appeals cannot transition again.
- An **upheld** appeal changes the report: default `reportAction` is `remove`
  (privacy/incorrect/other) or `none` (institution_response); staff may pass
  `reportAction: remove | redact_review | none` explicitly

### Flag
- `reportId` + `caseId`: the published report being flagged
- `reason` (canonical): privacy_leak, misinformation, threat, harassment,
  copyright, other
- `status` (canonical): open, reviewed, actioned, dismissed
- An **actioned** flag changes the report: default `reportAction` is `remove`
  for privacy_leak, `redact_review` otherwise; staff may override explicitly.
  Final `actioned`/`dismissed` flags cannot transition again.

### InstitutionResponse
- Right-to-reply recorded by staff on a published report within their
  assignment scope; public shape `{id, institutionId, body, respondedAt,
  verified}`. `contactEmail` is visible only to an Admin or the assigned
  moderator. Bodies containing high-severity PII and future `respondedAt`
  values (beyond a small clock-skew allowance) are rejected. Shown in report
  detail `responses[]` and track view.

### NotificationLog
- Every mail attempt: sent / failed / not_configured / skipped_no_recipient.
  No provider configured = honest `not_configured`, never fake success.

### Person
- `slug`: URL identifier
- `name`: Person name
- `nameVisibility`: hidden, published, redacted (hidden/redacted: Admin only)
- `reportCount` / `verifiedCount`: published matching reports / published
  verified matching reports; name matching normalises whitespace,
  punctuation, zero-width characters and common Bengali honorifics

### Evidence
- `reportId`: Reference to report
- `type`: document, image, audio, video
- `verified`: Boolean verification status; setting it to `false` clears
  `verifiedBy` and `verifiedAt`
- `url`: File storage URL
- Maximum 20 evidence files per report; evidence lists are paginated

### AuditLog
- `userId`: Who performed action
- `action`: What was done (e.g., report:status_change)
- `targetType`: What was affected (report, user, etc.)
- `details`: Action-specific metadata

## 🛠️ Development

### Available Scripts

```bash
pnpm dev                  # Start development server with hot reload
pnpm build                # Build src/ for production
pnpm vercel-build         # Same production build used by Vercel
pnpm start                # Start production server
pnpm typecheck            # tsc --noEmit (src, api, tests, Vitest config)
pnpm lint                 # ESLint (src, api, tests, Vitest config)
pnpm lint:fix             # ESLint with --fix
pnpm test                 # Vitest integration tests (in-memory MongoDB)
pnpm test:watch           # Vitest watch mode
pnpm format               # Format code with Prettier
pnpm seed                 # Seed database with sample data
pnpm seed:admin           # Create first Admin from SEED_ADMIN_* env
pnpm backfill:phase2      # Dry-run: institution links, counters, history, enums
pnpm backfill:phase2 --apply  # Apply the backfill
pnpm migrate:secret-tokens    # Hash legacy plaintext secret tokens
pnpm migrate:phase3       # Phase 3 indexes/backfills (see Deployment)
pnpm clean                # Clean build directory
```

### Environment Variables

See `.env.example` for the complete, commented list (placeholders only).
Required: `MONGODB_URI`, `JWT_SECRET` (32+ chars, identical on the frontend).
Production also needs `CLIENT_URL`, `CLOUDINARY_URL` (evidence),
`TRUST_PROXY=1` behind Vercel/a proxy. Optional: MongoDB pool/timeout tuning
(`MONGODB_MAX_POOL_SIZE`, `MONGODB_SERVER_SELECTION_TIMEOUT_MS`,
`MONGODB_CONNECT_TIMEOUT_MS`, `MONGODB_SOCKET_TIMEOUT_MS`), mail
(`RESEND_API_KEY` **or**
`SMTP_HOST/SMTP_PORT/SMTP_SECURE/SMTP_USER/SMTP_PASS`, plus `FROM_EMAIL`,
`ADMIN_EMAIL`), `TRUSTED_PROXY_SECRET` (below), `JWT_EXPIRES_IN` (default
`1d`), seed variables. `RATE_LIMIT_DISABLED=true` is for tests/local
automation only and is ignored in production.


## 🔒 Security Features

- **Helmet.js**: Security headers
- **Rate Limiting**: global 1000/15min per visitor bucket; login 20/15min
  (IP+email, successes skipped); appeal/flag submit 10/hour; track 60/15min;
  evidence upload 60/hour. Because the frontend calls this API server-side,
  the frontend **server** should forward the real visitor IP with headers
  `X-Shighush-Proxy-Secret: <TRUSTED_PROXY_SECRET>` and
  `X-Shighush-Client-IP: <visitor IP>`. The forwarded IP is honoured only
  when the secret matches (timing-safe) and the IP is valid; without the
  secret configured the headers are ignored, so buckets cannot be spoofed
  or evaded by direct callers. Keep the secret server-side only.
- **CORS**: Cross-origin protection
- **JWT**: Secure authentication with DB-fresh user/role/active checks and
  `tokenVersion` revocation on logout, password/role change and deactivation
- **bcrypt**: Password hashing
- **Zod**: Input validation, including mandatory report consent
- **Bounded queries**: list filters are whitelisted, object-style query
  injection is ignored, regex search is escaped and pagination is capped
- **Request IDs**: safe caller `X-Request-Id` values are preserved (otherwise
  a UUID is generated), returned in the response header and error envelope,
  and included in access logs without logging query strings or headers
- **PII Detection**: Auto-detects personal info
- **Audit Logging**: Tracks all admin actions
- **No public staff endpoints**: user management requires an Admin JWT
- **Evidence access control**: staff JWT or reporter `X-Report-Token`; files are never served from a public static path (Cloudinary `CLOUDINARY_URL` in production, local disk in development only)

## 📝 PII Detection

Automatically detects and flags:
- Phone numbers (BD format): 01XXXXXXXXX
- Email addresses
- National ID (NID): 10-17 digits
- Passport numbers

## 🧪 Testing

Automated integration tests use Vitest, Supertest and an in-memory MongoDB:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

GitHub Actions (`.github/workflows/ci.yml`) runs the same checks on pushes
and pull requests to `master`, using a frozen pnpm install.

Manual smoke checks:

```bash
# Liveness (does not touch MongoDB) and readiness (MongoDB ping)
curl http://localhost:4000/api/v1/health/live
curl http://localhost:4000/api/v1/health/ready

# Test login
curl -X POST http://localhost:4000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"<SEED_ADMIN_EMAIL>","password":"<SEED_ADMIN_PASSWORD>"}'

# Test authenticated endpoint
curl http://localhost:4000/api/v1/admin/stats \
  -H "Authorization: Bearer YOUR_TOKEN_HERE"
```

## 🚢 Deployment

### Build for Production

```bash
pnpm build
pnpm start
```

### Environment Variables (Production)
- Set `NODE_ENV=production`
- Use strong `JWT_SECRET`
- Use production MongoDB URI
- Configure `CLIENT_URL` (CORS allowlist) and `FRONTEND_URL`
- Add `RESEND_API_KEY` or `SMTP_*` for emails, `ADMIN_EMAIL` for staff alerts
- Set `TRUSTED_PROXY_SECRET` (same value on the frontend server) for per-visitor rate limits
- Optionally tune `MONGODB_MAX_POOL_SIZE` and the `MONGODB_*_TIMEOUT_MS`
  variables for the deployment's MongoDB topology
- Run `pnpm backfill:phase2 --apply` once after deploying Phase 2
- Run `pnpm migrate:phase3` once against each existing database before or
  during the Phase 3 deployment. It drops the old appeal partial-unique
  index, syncs Phase 3 indexes, backfills user `isActive`/`tokenVersion`
  defaults, sets the case-ID counter from existing reports and recomputes
  person counters. It does not fabricate consent for legacy reports.
- Verify `/api/v1/health/live` returns 200 and `/api/v1/health/ready`
  returns 200 only when MongoDB is reachable (503 when it is not)

### Recommended Hosting
- **Backend**: Railway, Render, DigitalOcean, AWS
- **Database**: MongoDB Atlas (free tier available)
- **File Storage**: Cloudflare R2, AWS S3, Supabase Storage

## 📚 API Response Format

### Success Response
```json
{
  "success": true,
  "data": { ... }
}
```

### Error Response
```json
{
  "success": false,
  "message": "বাংলা বার্তা",
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "বাংলা বার্তা",
    "details": [{ "field": "email", "message": "..." }]
  }
}
```
List endpoints use `{ "success": true, "data": [...], "meta": { "page": 1, "limit": 20, "total": 0, "totalPages": 0 } }`.
Errors also include `requestId`, matching the `X-Request-Id` response header.
Delete/logout-style successes use `{ "success": true, "data": null,
"message": "..." }`.

## 🔑 Secret token migration

Reporter secret tokens are now stored only as SHA-256 hashes
(`secretTokenHash`); the plaintext is shown once at submission and sent
back via the `X-Report-Token` header. Reports created before this change
stored the plaintext in `secretToken`. Migrate once (hashing the stored
plaintext keeps reporters' existing tokens working. Run the bundled
one-time migration (safe to re-run):

```bash
pnpm migrate:secret-tokens
```

Until migrated, those older reports cannot be tracked or have evidence
accessed with their token. Also rotate `JWT_SECRET` and any previously
used default staff passwords if they were ever deployed.

## 🤝 Contributing

1. Follow TypeScript best practices
2. Use Zod for input validation
3. Add audit logs for sensitive actions
4. Write Bengali messages for user-facing strings
5. Document new endpoints in this README

## 📄 License

ISC (see package.json) - Built for civic transparency in Bangladesh 🇧🇩

---

**যোগাযোগ**: admin@shighush.com  
**সাইট**: https://shighush.com
