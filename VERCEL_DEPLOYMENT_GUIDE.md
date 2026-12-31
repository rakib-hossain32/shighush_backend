# Vercel Deployment Guide

## সমস্যা সমাধান সম্পন্ন ✅

### মূল সমস্যা:
- Express v5 (beta) এর TypeScript type definitions সমস্যা
- Vercel build configuration সঠিক ছিল না

### সমাধান করা হয়েছে:

#### 1. Express Version Downgrade
```json
"express": "^4.21.2"  // v5 থেকে downgrade (package.json-ই সত্যের উৎস)
```

#### 2. Vercel Configuration (`vercel.json`)
```json
{
  "version": 2,
  "builds": [
    {
      "src": "api/index.ts",
      "use": "@vercel/node"
    }
  ],
  "routes": [
    {
      "src": "/(.*)",
      "dest": "/api/index.ts"
    }
  ]
}
```

#### 3. Serverless Function Handler (`api/index.ts`)
The handler reuses the cached MongoDB connection on warm invocations and
awaits it on cold starts. If MongoDB is unavailable it still passes the
request to Express so liveness can succeed while readiness and database
routes return an honest 503 instead of claiming health.

#### 4. Package.json Scripts
```json
"build": "tsc -p tsconfig.build.json && tsc-alias -p tsconfig.build.json",
"vercel-build": "tsc -p tsconfig.build.json && tsc-alias -p tsconfig.build.json"
```
`api/index.ts` is included in `pnpm typecheck`; the production build emits
only `src/`.

#### 5. Dependencies Added
```bash
pnpm add -D @vercel/node
```

## Deployment Steps

### Option 1: Git Push (Automatic)
```bash
git add .
git commit -m "fix: downgrade Express to v4 for Vercel compatibility"
git push origin master
```
Vercel automatically detect করবে এবং deploy করবে।

### Option 2: Vercel CLI (Manual)
```bash
cd shighush_backend
vercel --prod
```

## Environment Variables

Vercel dashboard এ নিচের environment variables set করতে হবে:

```
NODE_ENV=production
MONGODB_URI=<your-mongodb-uri>
# Optional bounded MongoDB pool/timeout tuning:
# MONGODB_MAX_POOL_SIZE=10
# MONGODB_SERVER_SELECTION_TIMEOUT_MS=5000
# MONGODB_CONNECT_TIMEOUT_MS=10000
# MONGODB_SOCKET_TIMEOUT_MS=45000
JWT_SECRET=<at-least-32-random-characters; identical on the frontend; server refuses to start without it>
CLIENT_URL=<your-frontend-url>
CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>  # required for evidence uploads in production
TRUST_PROXY=1
RESEND_API_KEY=<your-resend-api-key>
# Do not set RATE_LIMIT_DISABLED in production; it is test/local only and is
# ignored when NODE_ENV=production.
```

প্রথম Admin তৈরিতে কোনো default credential নেই — `SEED_ADMIN_EMAIL` /
`SEED_ADMIN_PASSWORD` (strong password) দিয়ে `pnpm seed:admin` চালান
(production-এ `ALLOW_PRODUCTION_SEED=true` লাগবে)। পুরনো plaintext
secret token থাকলে `pnpm migrate:secret-tokens` চালান।

Phase 3 deployment-এর আগে/সময়ে existing database-এ একবার
`pnpm migrate:phase3` চালান। এটি পুরোনো appeal partial-unique index drop
করে, নতুন index sync করে, user `isActive`/`tokenVersion` default backfill
করে, existing report থেকে case-ID counter set করে এবং person counter
recompute করে। Legacy report-এর জন্য ভুয়া consent তৈরি করা হয় না।

## Verification

Deploy হওয়ার পর test করুন:
```bash
curl https://your-deployment.vercel.app/
curl https://your-deployment.vercel.app/api/v1/health/live
curl https://your-deployment.vercel.app/api/v1/health/ready
```

Root response service information দেয় এবং database health দাবি করে না:
```json
{
  "success": true,
  "data": {
    "service": "Shighush Backend API",
    "status": "ok",
    "endpoints": {
      "liveness": "/api/v1/health/live",
      "readiness": "/api/v1/health/ready",
      "health": "/api/v1/health"
    }
  }
}
```

`/health/live` process liveness যাচাই করে এবং MongoDB ছোঁয় না।
`/health/ready` ও `/health` readiness যাচাই করে: MongoDB ping সফল হলে
200/`healthy`, না হলে 503/`unhealthy`।

## Troubleshooting

### Build Errors
- Check Vercel build logs
- Verify all required files are committed
- Ensure `tsconfig.json` and `package.json` are not in `.vercelignore`

### Runtime Errors
- Check Vercel function logs
- Verify environment variables are set
- Ensure MongoDB connection string is correct

### TypeScript Errors
- Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` locally
- Check for any missing dependencies
- Verify `@vercel/node` is installed

## Files Changed

1. ✅ `package.json` - Express v4, vercel-build script
2. ✅ `vercel.json` - Serverless function configuration
3. ✅ `api/index.ts` - VercelRequest/VercelResponse types
4. ✅ `.vercelignore` - Proper ignore rules
5. ✅ Added `@vercel/node` dependency

## Success Criteria

- ✅ TypeScript compiles without errors
- ✅ Local build passes: `pnpm vercel-build`
- ✅ All required files in git
- ✅ Vercel configuration correct
- ✅ Serverless function handler updated

---

**Status**: Ready for Deployment 🚀
**Last Updated**: 2026-12-31 (Phase 3)
