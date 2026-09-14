# Vercel Deployment Guide

## সমস্যা সমাধান সম্পন্ন ✅

### মূল সমস্যা:
- Express v5 (beta) এর TypeScript type definitions সমস্যা
- Vercel build configuration সঠিক ছিল না

### সমাধান করা হয়েছে:

#### 1. Express Version Downgrade
```json
"express": "^4.22.2"  // v5.1.0 থেকে downgrade
"@types/express": "^4.17.25"  // v5.0.5 থেকে downgrade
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
```typescript
import '../src/config/env';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import app from '../src/app';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return app(req, res);
}
```

#### 4. Package.json Scripts
```json
"vercel-build": "echo 'Building for Vercel...' && tsc && tsc-alias"
```

#### 5. Dependencies Added
```bash
pnpm add -D @vercel/node
```

## Deployment Steps

### Option 1: Git Push (Automatic)
```bash
git add .
git commit -m "fix: downgrade Express to v4 for Vercel compatibility"
git push origin main
```
Vercel automatically detect করবে এবং deploy করবে।

### Option 2: Vercel CLI (Manual)
```bash
cd "d:\Rakib Hossain\Self Projects\New folder (2)\shighush_backend"
vercel --prod
```

## Environment Variables

Vercel dashboard এ নিচের environment variables set করতে হবে:

```
NODE_ENV=production
MONGODB_URI=<your-mongodb-uri>
JWT_SECRET=<your-jwt-secret>
CLIENT_URL=<your-frontend-url>
RESEND_API_KEY=<your-resend-api-key>
```

## Verification

Deploy হওয়ার পর test করুন:
```bash
curl https://your-deployment.vercel.app/
```

Expected Response:
```json
{
  "success": true,
  "service": "Shighush Backend API",
  "status": "healthy",
  "timestamp": "2026-09-14T18:13:02.377Z",
  "endpoints": {
    "health": "/api/v1/health",
    "auth": "/api/v1/auth",
    "reports": "/api/v1/reports"
  }
}
```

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
- Run `pnpm build` locally first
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
**Last Updated**: September 15, 2026
