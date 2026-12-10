# Lending — Collateral-Funded Bitcoin Advance Desk

Standalone ArkadeScript + TypeScript backend for non-recourse, collateral-funded Bitcoin advances on Arkade (`OptionIntentV2` + `OptionVaultV4`).

Users lock Bitcoin collateral into an Arkade vault and receive an upfront BTC payout (optionally routed atomically into an external swap VHTLC, such as Satora BTC → Arbitrum USDC) while keeping upside above the strike with **no margin calls**, **no dollar repayment obligation**, and **cooperative early settlement** at any time before expiry.

---

## Table of Contents

- [Financial Instrument](#financial-instrument)
- [Architecture & Process Topology](#architecture--process-topology)
- [Smart Contracts](#smart-contracts)
- [Pricing & Risk Guards](#pricing--risk-guards)
- [Position Lifecycle](#position-lifecycle)
- [HTTP API Reference](#http-api-reference)
- [Configuration & Environment Variables](#configuration--environment-variables)
- [Local Development & Testing](#local-development--testing)
- [Running & Deployment](#running--deployment)
- [Persistence & Operations](#persistence--operations)

---

## Financial Instrument

Every position is a bilateral BTC-settled Arkade option vault (`side = 1`, `funding_mode = 1`, user = `holder`, desk = `writer`) with strike $K = \text{LTV} \times S_0$ below spot:

| Mode | Kind | User (`holder`) payoff at expiry $S_T$ | Desk (`writer`) payoff at expiry $S_T$ | Economic equivalent |
|---|---|---|---|---|
| **All upside** | `0` | $\max\!\left(0,\; Q \cdot \frac{S_T - K}{S_T}\right)$ BTC | $Q - P_{\text{holder}}$ BTC | User keeps a long deep-ITM call (uncapped upside above $K$); desk buys the discount-certificate / covered-call base layer up to $K$ and pays its present value upfront. |
| **Cap upside** | `7` | $\max\!\left(0,\; Q \cdot \frac{\min(S_T, L) - K}{S_T}\right)$ BTC | $Q - P_{\text{holder}}$ BTC | Same as above, except the user also sells an OTM call at cap $L > S_0$ (holding a bull call spread $K \to L$) to lower the financing cost. |

- **Non-recourse downside:** If $S_T \le K$, the vault settles 100% of locked collateral $Q$ to the desk; the user keeps the upfront advance and never sends dollars back.
- **No liquidations or margin calls:** Payoff is evaluated once at maturity $T$ (via a pinned DIA BTC/USD fixing print) or upon cooperative early settlement (`OptionVaultV4.close`).
- **Atomic funding (`funding_mode = 1`):** Instead of the user paying option premium separately, the user locks full collateral $Q$ into `OptionIntentV2` and the desk atomically funds the vault with $Q$ while sending `payoutAmount = Q - premium` straight to `payoutScript` (either the user's Arkade script or a chained swap VHTLC).

---

## Architecture & Process Topology

One Docker image runs in two modes via `scripts/server.mjs`:

1. **Desk mode (default):** Exposes a single hardened HTTP proxy on `0.0.0.0:$PORT` (default `4180`) and supervises three loopback-only child services:

```text
                        ┌──────────────────────────────────────────────┐
  Clients / Wallets ───▶│  Public HTTP Proxy (0.0.0.0:4180)            │
  (HTTPS via Railway)   │  CORS · Security headers · IP rate limiting  │
                        └──┬───────────────┬───────────────────────────┘
                           │               │
             ┌─────────────▼───────┐ ┌─────▼───────────────────────────┐
             │ oracle (127.0.0.1:  │ │ desk (127.0.0.1:8788)           │
             │ 8789)               │◀┤ HTTP RFQ · Fill · Early close   │
             │ DIA Lasernet feed   │ │ Deribit IV/futures · Float mgmt │
             │ SQLite WAL fixings  │ └─────┬───────────────────────────┘
             └─────────────▲───────┘       │ writes positions.json
                           │               ▼
                        ┌──┴───────────────────────────────────────────┐
                        │ settler (127.0.0.1:8790) — keyless           │
                        │ Primary DIA settle · Tier-1 backup · Void    │
                        └──────────────────────────────────────────────┘
```

2. **Backup DIA relayer mode (`ORACLE_ONLY=1`):** Runs only the read-only DIA fixing oracle behind the public HTTP proxy (`oracle-b` / `oracle-c`) for independent mainnet Tier-1 backup settlement.

### Repository Layout

| Path | Responsibility |
|---|---|
| `contracts/` | `OptionIntentV2` and `OptionVaultV4` ArkadeScript sources (`option_intent_v2.ark`, `option_vault_v4.ark`, `payoffs_v4.ark`, `dia_csfs.ark`), frozen JSON artifacts, compiler helper (`compile.mjs`), and Go VM parity tests (`contracts/go/v4_collateral_test.go`). |
| `protocol/` | Black-76 put-call parity pricing (`pricing.ts`), Deribit live IV surface & dated futures curve (`deribit.ts`), Taproot contract binding (`contracts.ts`), witness-masked `ArkadeTapSighash` early close (`arkade-sighash.ts`), DIA EIP-712 verification (`dia.ts`, `fixing.ts`), mainnet startup guards (`mainnet-guards.ts`), `executord` delegation templates (`executor.ts`), and SQLite storage (`sqlite-storage.ts`). |
| `oracle/` | Stateless DIA Lasernet BTC/USD price poller/websocket listener (`feed.ts`), anti-equivocating SQLite WAL store (`store.ts`), and canonical fixing signer (`service.ts`). |
| `desk/` | HTTP API router (`api.ts`), RFQ validation & pricing (`rfq-handler.ts`), spot & basis guards (`guards.ts`, `spot.ts`), atomic fill builder (`fill.ts`), cooperative early-close coordinator (`close.ts`), book/exposure accounting (`book.ts`), sliding-window rate limiter (`rate-limit.ts`), and VTXO recovery/renewal (`maintain.ts`, `finalize.ts`). |
| `settle/` | Keyless V4 settlement daemon (`main.ts`, `vault.ts`, `oracle.ts`, `positions.ts`, `progress.ts`) with primary fixing, Tier-1 backup fixing after `expiry + 6h`, and void fallback. |
| `scripts/` | All-in-one supervisor & public proxy (`server.mjs`), contract compiler (`compile-contracts.mjs`), offline mainnet key generator (`gen-mainnet-keys.mjs`), and read-only infrastructure preflight (`mainnet-preflight.mjs`). |

---

## Smart Contracts

### `OptionIntentV2` (`contracts/option_intent_v2.ark`)

Bilateral RFQ funding gate ensuring atomic delivery-versus-payment:

| Path | Condition | Behavior |
|---|---|---|
| `finalize()` | Before `deadline`, intent at input 0 | Enforces exact `tx.outputs[0] == payoutAmount` to `payoutScript` (must not alias vault or desk), `tx.outputs[1] >= collateral` to `optionScript`, and excess user change (`> 330` sats) back to `userScript`. |
| `cancel()` | After `deadline` | Permissionless 100% refund of the funded intent coin back to `userScript`. |
| `cancelAuto()` / `cancelCltv()` | After `deadline` | CLTV-gated tapleaf allowing `executord` to auto-refund expired unfilled intents back to `userScript`. |
| `unilateral()` | After CSV `exit` delay | L1 unilateral escape signed by `userPk`. |

### `OptionVaultV4` (`contracts/option_vault_v4.ark`)

Collateral vault holding $Q$ sats from fill until early close or maturity settlement:

| Path | Condition | Behavior |
|---|---|---|
| `settle()` | After `expiry`, DIA print in `[expiry, expiry + 60]` | Verifies pinned DIA Lasernet EIP-712 BTC/USD print + primary `oraclePk` canonical fixing signature, then splits collateral strictly by `PayoffsV4.holderPayoff`. |
| `settleDiaBackup()` | After `expiry + 6h` (`21,600s`) | Tier-1 backup replacing an offline primary oracle. Requires **both** a pinned DIA EIP-712 print in `[expiry, expiry + 60]` **and** a signature from independent relayer `oracleB` (`backupIdx = 0`) or `oracleC` (`backupIdx = 1`). Backup keys cannot fabricate prices; there is no quorum override. |
| `close()` | Cooperative (both parties) | Early settlement signed by `writerPk` + `holderPk`, optionally bound to an 8-byte expiry timestamp in `packet(33)` so stale close proposals cannot be replayed. |
| `reboard()` | Permissionless batch renewal | Renews vault VTXO across Arkade round expiries via `this.tunnel` preserving exact script and value (delegated to `executord` upon fill). |
| `refund()` | After `expiry + voidAfter` (`>= 7 days` / `604,800s` enforced in script) | Permissionless void if all three DIA relayers remain unavailable for a full week: returns `premium` to `holderScript` and `locked - premium` to `writerScript`. |
| `refundBackup()` | L1 after `fallbackDelay` | Cold `backupPk` sweep using the `refund` covenant if both Arkade server and emulator are unreachable. |
| `unilateral()` | L1 after `finalExitDelay` | 2-of-2 multisig (`writerPk` + `holderPk`) L1 exit. |

Sub-dust payouts (`<= 330` sats) are folded into the surviving counterparty output so settlement transactions remain valid on Bitcoin/Arkade.

---

## Pricing & Risk Guards

### Option Pricing (`protocol/pricing.ts`, `protocol/deribit.ts`)
- **Two-strike OTM IV surface:** Fetches Deribit's live BTC option book (30s cache, 5m stale fallback) and interpolates total variance across strike and expiry using liquid OTM puts for strikes below spot and OTM calls for strikes above spot.
- **Dated futures carry floor:** Fetches Deribit's dated futures curve (`fetchForwardCurve`, 30s cache) and computes `effectiveRate = max(DESK_FUNDING_RATE, marketCarryRate)` so backwardated futures never push desk financing below its configured funding rate floor.
- **Deep-ITM spread decomposition:** Applies `DESK_FINANCING_SPREAD_BPS` annualized on strike $K$ plus `DESK_EXTRINSIC_SPREAD_BPS` on the extrinsic put/cap legs only (never applying an OTM percentage markup to deep-ITM intrinsic value).
- **Adverse spot pricing:** Evaluates both oracle spot and live exchange spot (`adverseOptionSpotAndFair`) and quotes at the more conservative spot for the desk (including interior grid search for non-monotonic `kind 7`).

### Operational & Risk Limits (`desk/guards.ts`, `desk/rfq-handler.ts`, `desk/rate-limit.ts`)
- **Oracle & basis checks:** Refuses quotes if DIA oracle spot is older than `90s` (`ORACLE_SPOT_MAX_AGE_S`) or diverges from live exchange spot by more than `100` bps (`1.00%`, `BASIS_MAX_BPS`).
- **Collateral & strike guardrails:** LTV strictly within `[20%, 75%]`, cap multiplier `>= 1.25×` spot for `kind 7`, tenor up to `210` days (`DESK_COLLATERAL_MAX_TENOR_S`), per-position USD advance cap (`DESK_COLLATERAL_MAX_ADVANCE_CENTS`), and per-strike / total book exposure caps (`DESK_STRIKE_CAP`, `DESK_TOTAL_CAP`).
- **VTXO coin-expiry floor:** Desk float selection (`eligibleFloatBalance`) enforces `minCoinExpiry` (`>= 1h` reboard runway for long tenors, plus at least `24h` or caller-specified `min_coin_expiry` when chaining an external swap VHTLC).
- **Rate limiting:**
  - Public proxy (`scripts/server.mjs`): `60` `POST /api/v1/rfq` and `10` action POSTs per minute per client IP (respecting `TRUST_PROXY_HOPS`).
  - Desk (`desk/main.ts`): `60` RFQ/min per client (`DESK_HTTP_RFQ_PER_CLIENT_RPM`), `120` RFQ/min global (`DESK_HTTP_RFQ_RPM`), max `3` concurrent open unpaid quotes per client (`200` global).
  - Non-booking previews (`indicative: true`) check exposure caps and float without consuming open-quote slots or watching intent scripts.
- **Early close protection (`desk/close.ts`):** Close quotes expire in `30s`, refuse within `15` minutes of expiry (`CLOSE_CUTOFF_S = 900`), verify caller authorization, apply last-look spot/vol verification before co-signing, and enforce `ArkadeTapSighash` commitment to `checkpointTapscript` and `packet(33)`.

---

## Position Lifecycle

1. **Discovery:** Wallet fetches `GET /api/v1/info` for supported programs, limits, and reference spot.
2. **Preview:** Wallet sends `POST /api/v1/rfq` with `indicative: true` for `kind 0` and `kind 7` to solve collateral and display rates without booking desk slots.
3. **Bound Quote:** On confirmation, wallet optionally creates an external swap VHTLC (e.g. Satora), then requests a booked `POST /api/v1/rfq` pinning `payout_amount`, `payout_pk_script`, and `min_coin_expiry`.
4. **Local Verification:** Wallet rebuilds `OptionIntentV2` and `OptionVaultV4` locally from pinned keys and compiled artifacts, verifies every address/amount/delay, persists the position record, and registers `cancelAuto` with `executord`.
5. **Atomic Fill:** User funds `OptionIntentV2`. The desk detects the funded intent, runs last-look checks, builds the atomic fill transaction paying `payoutAmount` → `payoutScript` and `collateral` → `OptionVaultV4`, finalizes checkpoints, and delegates vault `reboard()` to `executord`.
6. **Exit (either path):**
   - **Early Settle:** Wallet requests `POST /api/v1/close-rfq`, signs the close transaction + `packet(33)` deadline, and submits `POST /api/v1/close-rfq/:closeId/execute`. Desk verifies, co-signs, broadcasts, and releases exposure.
   - **Maturity Settlement:** After `expiry + 60s`, the keyless settler (or any caller via `POST /api/v1/positions/:rfqId/settle`) settles using the primary DIA fixing; after `expiry + 6h`, it falls back to `settleDiaBackup` using `BACKUP_ORACLE_URLS`; after `expiry + voidAfter` (`>= 7d`), `refund()` is available permissionlessly.

---

## HTTP API Reference

All public routes are served by `scripts/server.mjs` with `cache-control: no-store`, strict security headers, and CORS enabled.

### Desk Mode (default)

| Method & Path | Description |
|---|---|
| `GET /healthz` | Service health (`ok`, `mode`, `network`, `stage`, `oracleAgeS`, `oracleStale`). |
| `GET /api/v1/info` | Desk capabilities, pinned pubkeys (`deskPubkey`, `oraclePubkey`, `oracleBPubkey`, `oracleCPubkey`, `backupPubkey`, `serverKey`, `emulatorKey`), URLs, allowed kinds/sides, collateral/tenor/advance limits, `draining`, `oracleStale`, and current `spotCents`. |
| `POST /api/v1/rfq` | Request an indicative (`indicative: true`) or booked quote (`type: "rfq_request"`). Returns `200` (`rfq_quote`) or refusal (`rfq_refusal`) with status `400` (bounds/script), `409` (`price moved`, `rfq_id used`), `429` (`rate limit`, `too many open quotes`, `desk busy`), or `503` (`price basis`, `oracle stale`, `float short`, `exposure`, `draining`, `deribit unavailable`). |
| `GET /api/v1/rfq/:rfqId` | Current status of a booked quote (`open`, `filled`, `closed`, `expired`, `fillTxid`, `closeTxid`). |
| `GET /api/v1/positions` | List filled/closed positions filtered by `?pubkey=<64-hex>` or `?script=<p2tr-hex>` (optional `include_closed=0`). |
| `POST /api/v1/positions/:rfqId/reboard` | Trigger vault renewal when inside `renewalWindowS` (cooldown-protected). |
| `POST /api/v1/positions/:rfqId/settle` | Trigger maturity settlement using the primary DIA fixing (cooldown-protected). |
| `POST /api/v1/positions/:rfqId/refund` | Trigger void refund after `expiry + voidAfter` (cooldown-protected). |
| `POST /api/v1/close-rfq` | Request a 30s cooperative early-settlement quote (`type: "close_request"`). |
| `POST /api/v1/close-rfq/:closeId/execute` | Submit holder's signature to co-sign and broadcast early close (`type: "close_submit"`). |
| `GET /api/v1/oracle/prices` | Recent DIA BTC/USD samples (`?from=&to=&limit=`). Also aliased at `GET /api/prices` and `GET /oracle/prices`. |
| `GET /api/v1/oracle/fixing` | Canonical signed DIA fixing for `?expiry=<unix-sec>`. Also aliased at `GET /api/fixing` and `GET /oracle/fixing`. |

### Backup Relayer Mode (`ORACLE_ONLY=1`)

Exposes only read-only oracle routes: `GET /healthz`, `GET /` / `GET /api/status`, `GET /api/prices` / `GET /oracle/prices`, and `GET /api/fixing` / `GET /oracle/fixing`.

### Loopback-Only Internal Endpoints

Never exposed on the public port (`0.0.0.0:$PORT`):
- Desk (`127.0.0.1:8788`): `GET /status`, `POST /admin/drain` (`Authorization: Bearer <DESK_ADMIN>`).
- Oracle (`127.0.0.1:8789`): `GET /api/status`, `POST /api/intent` (`Authorization: Bearer <ORACLE_ADMIN>`).
- Settler (`127.0.0.1:8790`): `GET /status`.

---

## Configuration & Environment Variables

### Supervisor & Network

| Variable | Default | Description |
|---|---|---|
| `NETWORK` | `mutinynet` | Target network: `bitcoin` (or `mainnet`), `mutinynet`, `regtest`, `testnet`, `signet`. |
| `ORACLE_ONLY` | `false` | Set `1`/`true` to run strictly as a standalone backup DIA relayer (`oracle-b` / `oracle-c`). |
| `PORT` | `4180` | Public HTTP proxy listen port. |
| `LENDING_DATA_DIR` | `~/.lending-server` (Docker: `/data`) | Root directory for SQLite stores, wallet state, `book.json`, and `positions.json`. |
| `TRUST_PROXY_HOPS` | `1` | Number of reverse proxy hops to peel from `X-Forwarded-For` for IP rate limiting (set `2` on Railway). |
| `ARK_URL` / `EMULATOR_URL` / `EXECUTOR_URL` | Profile default | Override Arkade server, emulator, or `executord` endpoints (`EXECUTOR_URL=none` disables delegation). |

### Keys & Mainnet Custody (Fail-Closed on `NETWORK=bitcoin`)

Startup on Bitcoin mainnet refuses to boot (`protocol/mainnet-guards.ts`) unless all keys are present, valid, and pairwise distinct:

| Variable | Required on Mainnet | Description |
|---|---|---|
| `DESK_KEY` | Yes | 64-hex private key for the desk's hot Arkade float wallet. |
| `ORACLE_KEY` | Yes | 64-hex private key for primary DIA fixing co-signature (distinct from `DESK_KEY`). |
| `ORACLE_ADMIN` | Yes (`>= 16` chars) | Loopback admin bearer token for oracle intent ingestion (also fallback for `DESK_ADMIN`). |
| `ORACLE_B_PUBKEY` / `ORACLE_C_PUBKEY` | Yes (auto NUMS off-mainnet) | 64-hex x-only pubkeys of the two independent Tier-1 backup DIA relayers. |
| `BACKUP_ORACLE_URLS` | Yes | Comma-separated HTTPS origins of `oracle-b` and `oracle-c` used by the settler after `expiry + 6h`. |
| `BACKUP_EMULATOR_PUBKEY` | Yes | 64-hex x-only cold custody pubkey for L1 `refundBackup` (private key stays offline). |
| `DESK_ADMIN` | Optional | Loopback admin bearer token for `/admin/drain` (defaults to `ORACLE_ADMIN`). |

### Pricing, Limits & Operations

| Variable | Default | Description |
|---|---|---|
| `DESK_FUNDING_RATE` | *Required* | Annualized USD funding rate floor in `(0, 1]` (e.g. `0.02` = 2%/yr). |
| `DESK_BTC_FUNDING_RATE` | `0` | Optional annualized BTC inventory carry rate. |
| `DESK_FINANCING_SPREAD_BPS` | `150` | Annualized financing spread on strike $K$ in bps (e.g. `25` = 0.25%/yr). |
| `DESK_EXTRINSIC_SPREAD_BPS` | `1000` | Percentage spread on extrinsic option legs in bps (e.g. `150` = 1.5%). |
| `DESK_SPREAD_BPS` / `DESK_CLOSE_SPREAD_BPS` | `1000` | Standard spread / early-close spread in bps. |
| `DESK_COLLATERAL_MAX_ADVANCE_CENTS` | `500000` (`$5,000`) | Per-position USD advance cap in cents (`50000` = `$500`). |
| `DESK_COLLATERAL_MIN` | Mainnet `1000000` / Testnet `10000` | Minimum vault collateral in sats (bounded on mainnet by `vtxoMaxAmount`). |
| `DESK_STRIKE_CAP` | Profile max | Maximum open downside exposure per strike in sats. |
| `DESK_TOTAL_CAP` | `10 × collateralMax` | Maximum total open desk exposure across all positions in sats. |
| `DESK_V4_VOID_AFTER_S` | `604800` (7d) | Post-expiry void delay in seconds (script minimum `604800`). |
| `DESK_MIN_TENOR_S` / `DESK_COLLATERAL_MAX_TENOR_S` | `300` / `18144000` (210d) | Allowed option tenor bounds in seconds. |
| `DESK_ALLOWED_KINDS` | `0,7` | Comma-separated subset of `0` (uncapped) and `7` (capped). |
| `DESK_HTTP_RFQ_RPM` | `120` | Global HTTP RFQ rate limit per minute. |
| `DESK_HTTP_RFQ_PER_CLIENT_RPM` | `60` | Per-client HTTP RFQ rate limit per minute (when running `desk/main.ts` directly). |
| `DESK_RENEWAL_WINDOW_S` | `86400` (24h) | Window before VTXO expiry during which public `/reboard` requests are accepted. |
| `DESK_DRAIN` | `false` | Set `1`/`true` to refuse new RFQs while continuing to fill, close, and settle existing vaults. |
| `DESK_VOL` | *Unset* (live Deribit) | Fixed IV override for local testing/regtest only. |
| `SAMPLE_MS` / `DIA_WS` / `FIX_GRID_S` | `20000` / `wss://rpc.diadata.org` / `300` | DIA oracle polling cadence, websocket URL, and fixing expiry grid. |

---

## Local Development & Testing

**Prerequisites:** Node.js `>= 22.12`, `pnpm`, and Go (only required for `pnpm test:vm`).

```bash
pnpm install
pnpm typecheck          # TypeScript check (tsc --noEmit)
pnpm test               # Full Node unit & integration suite (79 tests)
pnpm test:vm            # Go ark-lib / emulator VM parity tests for OptionIntentV2 & OptionVaultV4
pnpm compile:contracts  # Recompile .ark sources to .artifact.json (only when intentionally updating contracts)
```

---

## Running & Deployment

### Local Mutinynet (All-in-One)

```bash
NETWORK=mutinynet \
DESK_FUNDING_RATE=0.05 \
DESK_COLLATERAL_MAX_ADVANCE_CENTS=500000 \
pnpm server
```

On non-mainnet networks, missing `DESK_KEY` / `ORACLE_KEY` are auto-generated under `$LENDING_DATA_DIR/keys.json`, and `ORACLE_B_PUBKEY` / `ORACLE_C_PUBKEY` default to provably unspendable NUMS keys. Fund the printed `tark1...` desk address to move `/healthz` from `stage: "fund-desk"` to `stage: "ready"`.

### Standalone Backup DIA Relayer (`oracle-b` / `oracle-c`)

```bash
ORACLE_ONLY=1 \
NETWORK=bitcoin \
ORACLE_KEY=<64-hex> \
ORACLE_ADMIN=<32+ char token> \
pnpm server
```

### Docker

```bash
docker build -t lending .
docker run --rm -p 4180:4180 -v lending-data:/data \
  -e NETWORK=mutinynet \
  -e DESK_FUNDING_RATE=0.05 \
  lending
```

### Bitcoin Mainnet

See **[MAINNET.md](./MAINNET.md)** for the full 3-service Railway topology, 6-key custody table, capped smoke-test checklist, and wallet `VITE_ADVANCE_*` rollout steps.

```bash
pnpm mainnet:preflight                # Read-only check of arkade.computer, emulator, executor, DIA, Deribit, Satora
pnpm mainnet:keygen -- --out ~/keys   # Offline keygen for all mainnet keys + Railway/wallet env blocks
```

---

## Persistence & Operations

- **Persistent volume (`LENDING_DATA_DIR`, default `/data` in Docker):**
  - `oracle/oracle.sqlite` — DIA price history and anti-equivocated canonical fixings (SQLite WAL).
  - `desk/book.json` — Open, filled, closed, and expired RFQ records.
  - `desk/positions.json` — Active filled vaults watched by the keyless settler.
  - `desk/wallet/` — Arkade SDK SQLite wallet, contract, and intent state.
  - `desk/own-vaults/` & `settler/` — Idempotent settlement progress logs.
- **Graceful maintenance / drain:** Set `DESK_DRAIN=1` (or call loopback `POST http://127.0.0.1:8788/admin/drain`) to stop accepting new RFQs without interrupting fills, early closes, reboards, or maturity settlements.
- **Mainnet float sizing:** `arkade.computer` enforces `vtxoMaxAmount = 50,000,000` sats (`0.50 BTC`). Split larger desk balances across multiple `<= 0.45 BTC` VTXOs so fills always have eligible inputs.
- **Health monitoring:** Alert if `GET /healthz` returns non-200, `oracleStale: true`, or `stage !== "ready"` on `lending`, `lending-oracle-b`, or `lending-oracle-c`.
