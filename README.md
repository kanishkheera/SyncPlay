# SyncPlay

SyncPlay is a shared YouTube listening room with synchronized playback, room chat, and YouTube search. The repository is split into two independently deployable Vercel projects:

- `frontend/` — React and Vite web app
- `backend/` — Vercel serverless API for rooms, chat, playback, and YouTube search

## Deploy from GitHub to Vercel

Push this repository to GitHub, then create **two Vercel projects** and import the same repository into each one. Set each project's **Root Directory** as shown below.

### 1. Deploy the backend

- Root Directory: `backend`
- Framework: Other
- Add these environment variables in Vercel:
  - `YOUTUBE_API_KEY` — Google API key with YouTube Data API v3 enabled
  - `UPSTASH_REDIS_REST_URL` — Upstash Redis REST URL
  - `UPSTASH_REDIS_REST_TOKEN` — Upstash Redis REST token
  - `CLIENT_ORIGIN` — deployed frontend origin, for example `https://syncplay-web.vercel.app` (no trailing slash)
- Deploy and copy the backend domain, for example `https://syncplay-api.vercel.app`.

Upstash Redis is required for room state to persist and synchronize across serverless instances.

Creating a room reuses the room associated with the current browser's anonymous owner ID and starts a fresh chat conversation. Joining or reconnecting to a room preserves that room's chat. Clearing site storage or using another browser creates a different owner identity; the app has no account login, so it cannot identify the same person across devices. Owned room state and chat history expire after 30 days without activity. Search results and recommendations are cached in the browser so previous searches and previously shown suggestions can be reused without another YouTube API request.

### 2. Deploy the frontend

- Root Directory: `frontend`
- Framework: Vite
- Build command: `npm run build`
- Output directory: `dist`
- Add this environment variable for Production, Preview, and Development:
  - `VITE_API_BASE_URL` — backend URL plus `/api`, for example `https://syncplay-api.vercel.app/api`
- Deploy.

If the frontend domain changes, update the backend's `CLIENT_ORIGIN` and redeploy the backend. If the backend domain changes, update `VITE_API_BASE_URL` and redeploy the frontend.

## Local development

Run `npm install` and `npm run dev` from `frontend/`. Vite runs the React app and invokes the backend handler locally, so room creation works with one command and no Vercel CLI. Local room data stays in memory and resets when the dev server stops. Add `YOUTUBE_API_KEY` to the repository root `.env` or `backend/.env` to enable YouTube search; add the two Upstash variables if you want local rooms persisted in Redis.

To point the frontend dev server at the separately deployed backend, copy `frontend/.env.example` to `frontend/.env.local` and set `VITE_API_BASE_URL` to that backend's `/api` URL.

## Project layout

```text
frontend/
  src/                 React app and reusable UI components
  public/              Static assets
  vite.config.js       Vite config and local API proxy
  vercel.json          SPA rewrite rules
backend/
  api/[...route].js    Vercel serverless API
  package.json         Backend runtime configuration
  .env.example         Server-only environment variable template
```

Do not commit `.env` files or paste API credentials into frontend variables. Only `VITE_API_BASE_URL` belongs in the frontend; YouTube and Redis credentials belong in the backend environment.
