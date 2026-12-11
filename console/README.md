# NCL market maker console

Read-only operator console for the NCL V1 lending desk. It has four screens (Quote book, Exposure,
Liquidity and upkeep, Maturity) under one health strip, and every view fits the window: long tables page
instead of scrolling.

It talks only to the desk's admin read API through the public HTTP proxy:
`GET /api/v1/ncl/admin/{status,quotes,exposure,maturity}` with `Authorization: Bearer <DESK_ADMIN_READ>`.
The proxy only answers origins listed in the desk's `CONSOLE_ORIGINS`.

## The token never ships in the build

Anything prefixed `VITE_` is baked into the public JavaScript, so the console has no token variable. The
operator pastes the read-only token when the console opens. It is kept in `sessionStorage` for that tab
and dropped on Sign out or when the tab closes. A 401 or 403 sends the operator back to the token screen.

## Run it

```bash
cd console
npm install
cp .env.example .env        # optional: VITE_DESK_API_URL defaults to the Mutinynet desk
npm run dev                 # http://localhost:5173 (port pinned: it is in CONSOLE_ORIGINS)
```

`http://localhost:5173/?demo=1` opens the console on built-in demo data shaped like the API, with no token.

## Deploy (Railway service `lending-console`)

- Root directory: `console`
- Build command: `npm ci && npm run build`
- Start command: `npm start` (a dependency-free static server, `server.mjs`, on `$PORT`)
- Variable: `VITE_DESK_API_URL=https://lending-mutinynet-production.up.railway.app` (read at build time
  by Vite, and at start by `server.mjs` to pin the content security policy's `connect-src`)
- Health check: `/healthz`

The server sends a strict content security policy (scripts and styles from this origin only, network
calls only to the desk API), `X-Frame-Options: DENY` and `no-referrer`.

## Files

- `src/api.ts`: response types mirroring `desk/ncl-handler.ts`, and the fetch client
- `src/main.ts`: token screen, polling every 15 seconds (paused while the tab is hidden), routing
- `src/shell.ts`: header and health strip
- `src/views/*.ts`: the four screens
- `src/table.ts`: tables that page to fit their panel
- `src/demo.ts`: demo data for `?demo=1`
- `src/dom.ts`: DOM builder; desk text only ever enters through `textContent`
