# `@lit-workbench/web`

Interactive **TypeScript + React + D3.js** ancestry graph, screening queue, reading list, Zotero highlights, and progressive live Turso/Vercel viewer for Literature Workbench.

See the root [README.md](../../README.md) for architecture, quickstart, environment variables, and deployment instructions.

## Local Development

From the monorepo root:

```bash
npm install
npm run dev
```

Or inside `apps/web/`:

```bash
npm run dev
npm run typecheck
npm test
npm run build
```

## Configuration

Viewer branding, institutional library discovery URL, EZproxy prefix, and default project tags are configured via `lit.config.yaml` (synced to the `documents` table as `lit_config` by `lit db push`) or environment variables:

- `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` — live Turso / libSQL database connection
- `VIEWER_PASSWORD` — password gate enforced by `middleware.js`
- `SYNC_PASSCODE` — optional write passcode for screening, reading list, highlights, and job triggers
- `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPO_OWNER`, `GITHUB_CORPUS_REPO` — GitHub Actions workflow dispatch for search, Zotero sync, and screening apply
- `ZOTERO_API_KEY`, `ZOTERO_USER_ID` — Zotero Web API v3 access for `/api/zotero-resync`
- `EZPROXY_PREFIX`, `LIBRARY_DISCOVERY_URL` — optional institutional proxy / library discovery templates
