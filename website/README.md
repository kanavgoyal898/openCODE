# openCODE website

The landing page for openCODE. It's a standalone Next.js (App Router) app. It is **not** an npm workspace of the monorepo, so it has its own `package-lock.json`.

```bash
cd website
npm ci
npm run dev        # http://localhost:3000
npm run build      # production build (what CI and Vercel run)
npm run typecheck
```

## Deploying on Vercel

1. Import the GitHub repository in Vercel.
2. Set **Root Directory** to `website`. The framework preset (Next.js) and build command are detected automatically.
3. Deploy. Every push to `main` that touches `website/` redeploys, and pull requests get preview URLs.

The page is fully static. It has no environment variables, analytics or server code.

## Logo

`components/Logo.tsx` and `app/icon.svg` (the favicon) are the same artwork as `../docs/assets/logo.svg`, which is the source of truth.
