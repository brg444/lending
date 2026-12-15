# Lending — Non-Callable Bitcoin-Backed Loans on Arkade

Arkade Script + TypeScript lending desk, DIA fixing oracle, market maker console, and renewal keeper for non-callable, Bitcoin-backed loans on Arkade. Built on `@arkade-os/sdk@0.5.22` and the three browser-safe library packages from [`brg444/arkade-derivatives`](https://github.com/brg444/arkade-derivatives) (`@arkade-os/derivatives-contracts`, `@arkade-os/derivatives-pricing`, and `@arkade-os/derivatives-sdk`, pinned at `0.2.0-rc.2`).

The repository supports three contract tracks behind one hardened HTTP proxy:

1. **NCL V1 (`ncl_v1`, active retail protocol):** Standardized, tokenized, fungible non-callable Bitcoin-backed loans (`NclGenesisVaultV1`, `NclMintV1`, `NclVaultV1`, `NclOpenIntentV1`, `NclExitIntentV1`). Borrowers lock Bitcoin into a shared series vault, receive upfront dollars (native Arkade USD such as `USDT-W` on Rail B, or Bitcoin routed into an atomic Satora USDC VHTLC on Rail A), hold fungible Long tokens with **no liquidations** and **no margin calls**, and can repay early (with dollars or cashlessly in Bitcoin) or collect at maturity via a 2-of-3 DIA oracle quorum.
2. **Native Series (`series_native_v1`, opt-in behind `NCL_ENABLE_NATIVE_SERIES=1`):** Next-generation single-operator-key contracts (`pragma arkade ^0.2.0`, targeting `arkd >= 0.9.27` with zero external emulator sidecar) supplied by `@arkade-os/derivatives-contracts` and `@arkade-os/derivatives-sdk`, paired with authorized 1-of-2 hot keeper renewal (`infra/keeper/`) and shared half-up rounding parity between desk quotes and independent client verification.
3. **Legacy V4 (bilateral maintenance):** Per-position bilateral collateral-funded Bitcoin advance vaults (`OptionIntentV2` + `OptionVaultV4`), kept running untouched so existing V4 positions continue to reboard, close early, and settle cleanly at maturity.

---

## Table of Contents

- [Financial Instrument](#financial-instrument)
- [Architecture & Process Topology](#architecture--process-topology)
- [Smart Contracts](#smart-contracts)
- [Pricing & Risk Guards](#pricing--risk-guards)
- [NCL V1 Lifecycle & Upkeep](#ncl-v1-lifecycle--upkeep)
- [HTTP API Reference](#http-api-reference)
- [Market Maker Console & Security Model](#market-maker-console--security-model)
- [Configuration & Environment Variables](#configuration--environment-variables)
- [Local Development & Testing](#local-development--testing)
- [Running & Deployment](#running--deployment)
- [Persistence & Operations](#persistence--operations)

---

## Financial Instrument

### NCL V1 Standardized Series

Loans sharing the same **Strike 1** ($K_1$, USD per Bitcoin), optional **Strike 2** ($K_2 > K_1$, cap USD per Bitcoin, or `0` for uncapped), and **maturity** ($T$, aligned to the 300-second grid) share a single pooled NCL series vault. For every `1 Bitcoin` (`100,000,000` sats) locked into `NclVaultV1`, the series mints `100,000,000` fungible **Long** tokens (held by the borrower) and `100,000,000` fungible **Short** tokens (held by the market maker).

| Term | Definition |
|---|---|
| **Loan Amount** | Upfront USD received by the borrower at opening. |
| **Bitcoin Notional ($Q$)** | Sats locked in `NclVaultV1`. Equals the Long and Short token quantity minted. |
| **Repayment Amount** | $K_1 \times Q$ (in USD). Used to split collateral at maturity. |
| **Cap** | $K_2 \times Q$ (in USD, when $K_2 > 0$). Maximum USD collateral value credited to Long before deducting Repayment. |
| **Early Repayment (`usd_repay`)** | Borrower transfers Long tokens + quoted USD to a market maker and receives all $Q$ Bitcoin back (cap does not apply). |
| **Cashless Early Exit (`cashless`)** | Borrower transfers Long tokens to a market maker and receives net Bitcoin immediately without paying dollars. |
| **Paired Burn (`burn`)** | Any holder can burn equal Long and Short quantities permissionlessly against `NclVaultV1` to release the matching Bitcoin 1:1. |

At maturity $T$, a single canonical DIA BTC/USD closing price $S_T$ (co-signed by a 2-of-3 oracle quorum) settles collateral entirely in Bitcoin (`contracts/ncl_payoffs.ark`):

| Closing price $S_T$ | Long receives (per $Q$ tokens) | Short receives (per $Q$ tokens) |
|---|---|---|
| $S_T \le K_1$ | `0` | $Q$ Bitcoin (100% of collateral) |
| $K_1 < S_T \le K_2$ (or uncapped) | $\left\lfloor Q \cdot \frac{S_T - K_1}{S_T} \right\rfloor$ Bitcoin | $\left\lfloor Q \cdot \frac{K_1}{S_T} \right\rfloor$ Bitcoin |
| $S_T > K_2$ (capped) | $\left\lfloor Q \cdot \frac{K_2 - K_1}{S_T} \right\rfloor$ Bitcoin | $Q - \text{Long}$ (floored identically per side) |

Both sides round down (`floor-both-sides`), so pooled payouts never exceed the vault's Bitcoin balance across arbitrary multi-holder redemptions at any single canonical $S_T$.

### Legacy V4 Bilateral Advances

Legacy V4 positions (`side = 1`, `funding_mode = 1`) remain bilateral option vaults (`kind 0` uncapped, `kind 7` capped) with the same economic payoff profile per position, primary + Tier-1 backup DIA settlement, cooperative early close (`OptionVaultV4.close`), and permissionless `refund()` after `expiry + voidAfter` (`>= 7` days).

---

## Architecture & Process Topology

One Docker image runs in two modes via [scripts/server.mjs](scripts/server.mjs):

1. **Desk mode (default):** Exposes a single hardened public HTTP proxy on `0.0.0.0:$PORT` (default `4180`) and supervises three loopback-only child services:

```text
  Wallets (public /api/v1/*)          Console (origin-pinned /api/v1/ncl/admin/*)
              │                                       │
              └───────────────────┬───────────────────┘
                                  ▼
                ┌────────────────────────────────────────────────┐
                │  Public HTTP Proxy (0.0.0.0:4180)              │
                │  Origin-pinned console CORS · Security headers │
                │  IP rate limits · Read-only admin V1 default   │
                └──────┬──────────────────────────┬──────────────┘
                       │                          │
         ┌─────────────▼─────────┐   ┌────────────▼───────────────────────────┐
         │ oracle (127.0.0.1:    │   │ desk (127.0.0.1:8788)                  │
         │ 8789)                 │◀──┤ NCL V1 catalog, pricer, runner, admin  │
         │ DIA Lasernet feed     │   │ Legacy V4 RFQ · Fill · Early close     │
         │ Peer-quorum sync      │   │ Deribit IV/futures · Alert webhook     │
         │ SQLite WAL fixings    │   └────────────┬───────────────────────────┘
         └─────────────▲─────────┘                │ writes positions.json
                       │                          ▼
                    ┌──┴──────────────────────────────────────────────────────┐
                    │ settler (127.0.0.1:8790) — keyless V4 settler           │
                    └─────────────────────────────────────────────────────────┘

  Optional redundant host(s):
    scripts/ncl-keeper.ts — keyless permissionless NCL vault & lane renewer
                            (posts liveness heartbeats via KEEPER_TOKEN)
```

2. **Standalone Oracle / Backup Relayer mode (`ORACLE_ONLY=1`):** Runs only the DIA fixing oracle behind the public HTTP proxy (`oracle-b` / `oracle-c`), participating in the peer-quorum fixing agreement protocol (`PEER_ORACLE_URLS`) for NCL V1 and Tier-1 backup settlement for V4.

### Repository Layout

| Path | Responsibility |
|---|---|
| `contracts/` | Local frozen `ncl_v1` contracts (`ncl_genesis_vault_v1.ark`, `ncl_mint_v1.ark`, `ncl_vault_v1.ark`, `ncl_open_intent_v1.ark`, `ncl_exit_intent_v1.ark`, `ncl_payoffs.ark`), legacy V4 contracts (`option_intent_v2.ark`, `option_vault_v4.ark`, `payoffs_v4.ark`, `dia_csfs.ark`), frozen JSON artifacts, and Go VM parity tests (`contracts/go/`). Native `series_native_v1` contracts come directly from `@arkade-os/derivatives-contracts@0.2.0-rc.2`. |
| `protocol/` | NCL V1 Taproot binding & live genesis audit (`ncl-contracts.ts`), transaction builders (`ncl-tx.ts`), V1 SDK renewal reconciliation (`ncl-renewal.ts`, `ncl-executor.ts`), native series open-quote verification & borrower approval policy (`ncl-native-verify.ts`, `ncl-native-approval.ts`), shared pricing/payoff wrappers delegating to `@arkade-os/derivatives-pricing` (`ncl-payoff.ts`, `ncl-series.ts`, `pricing.ts`), Deribit live IV surface (`deribit.ts`), DIA EIP-712 verification & log-fallback RPC fetcher delegating crypto to `@arkade-os/derivatives-sdk` (`dia.ts`, `fixing.ts`), SQLite SDK repositories (`sqlite-storage.ts`), deduplicated alert webhook (`alerts.ts`), and mainnet startup guards (`mainnet-guards.ts`). |
| `infra/` | Authorized native (`series_native_v1`) renewal keeper built on `@arkade-os/sdk`'s `Batch` and `ArkadeContract` (`keeper/renewal.ts`, `keeper/registration.ts`, `keeper/reconciliation.ts`, `alerts.ts`), supporting CEL positive-fee funding and crash-safe SQLite batch registration locks. |
| `oracle/` | DIA Lasernet BTC/USD price poller/websocket listener (`feed.ts`), anti-equivocating SQLite WAL store with 40-day fixing retention and legacy sample migration (`store.ts`), durable split-view conflict triggers (`conflicts.ts`), and canonical fixing signer with pinned HTTPS peer-quorum convergence and strict low-S verification (`service.ts`). |
| `desk/` | Main supervisor & housekeeping loop (`main.ts`), shared API router & role auth (`api.ts`), NCL SQLite catalog & event log (`ncl-catalog.ts`), NCL public + `/v1/ncl/admin/*` API handler (`ncl-handler.ts`), shared native servicing & fail-closed keeper wiring (`ncl-native.ts`), NCL pricing (`ncl-pricing.ts`), execution/rebalance/redemption/renewal runner (`ncl-runner.ts`), legacy V4 RFQ/fill/close/book modules, spot & basis guards (`spot.ts`, `guards.ts`), rate limiter (`rate-limit.ts`), and wallet maintenance (`maintain.ts`, `finalize.ts`). |
| `settle/` | Keyless V4 settlement daemon (`main.ts`, `vault.ts`, `positions.ts`, `progress.ts`) plus shared strict low-S oracle / 2-of-3 quorum fetching (`option-oracle.ts`, `oracle.ts`). |
| `console/` | Read-only Market Maker Console web application (Quote book, Exposure + stress tabs, Liquidity & upkeep, Maturity) communicating strictly over origin-pinned `GET /api/v1/ncl/admin/*` with a session-only `DESK_ADMIN_READ` token. |
| `vendor/` | Pinned `@arkade-os/derivatives-{contracts,pricing,sdk}-0.2.0-rc.2.tgz` archives and `.sha256` verification manifests. |
| `scripts/` | All-in-one supervisor & public HTTP proxy (`server.mjs`), origin-pinned console proxy policy (`console-proxy.mjs`), standalone keyless V1 NCL keeper (`ncl-keeper.ts`), standalone borrower/operator recovery CLI (`recovery/recover.mjs`), two-process native qualification harness (`native-qualification/`), Mutinynet & mainnet series grid seeders (`ncl-seed-mutinynet-grid.ts`, `ncl-seed-mainnet-grid.ts`), live 3-oracle Mutinynet E2E (`ncl-lifecycle-mutinynet-e2e.ts`), contract compiler (`compile-contracts.mjs`), offline mainnet keygen (`gen-mainnet-keys.mjs`), and read-only infrastructure preflight (`mainnet-preflight.mjs`). |

---

## Smart Contracts

### NCL V1 Contracts

| Contract | File | Role & Key Paths |
|---|---|---|
| **`NclGenesisVaultV1`** | `contracts/ncl_genesis_vault_v1.ark` | One-time genesis binding of `1..64` `controlAsset` mint lanes via publisher signature (`bind`) after burning the genesis placeholder Long/Short pair; verified live against the arkd indexer (`verifyNclSeriesLive`). |
| **`NclMintV1`** | `contracts/ncl_mint_v1.ark` | Holds one `controlAsset` lane. `mint()` atomically pairs with `NclOpenIntentV1` to lock `Q` Bitcoin into `NclVaultV1`, mint exact `Q` Long + `Q` Short tokens, and tunnel the exact `controlAsset` lane back to `NclMintV1`. `reboard()` renews the lane permissionlessly with `controlAsset` intact. |
| **`NclVaultV1`** | `contracts/ncl_vault_v1.ark` | Pooled Bitcoin collateral vault. `burn()` releases `Q` Bitcoin 1:1 when burning equal Long + Short; `redeemLong()` / `redeemShort()` settle post-maturity using a single DIA EIP-712 print co-signed by any 2-of-3 pinned oracles (`(0,1)`, `(0,2)`, `(1,2)`); `merge()` consolidates fragmented vault VTXOs permissionlessly 2-to-1; `reboard()` renews collateral across Arkade rounds; `emergencyExit()` requires a 30-day CSV delay (`>= 2,591,744s`) plus 2-of-2 recovery signatures (`backupPkA`, `backupPkB`). |
| **`NclOpenIntentV1`** | `contracts/ncl_open_intent_v1.ark` | Atomic delivery-versus-payment gate for loan opening (`finalize` paying exact Bitcoin on Rail A or exact pinned USD asset on Rail B, plus `Q` Long tokens + overpay change; `cancel` / `cancelCltv` full refund after `deadline`; `unilateral` L1 exit). |
| **`NclExitIntentV1`** | `contracts/ncl_exit_intent_v1.ark` | Atomic early-exit gate for `usd_repay` and `cashless` exits (`finalize` enforces `outputs[0].value >= minBtcOut + tx.input.current.value`, returning the user's own carrier sats alongside the payout; `cancel` / `cancelCltv` refund after `deadline`). |

### Legacy V4 Contracts (Untouched)

- **`OptionIntentV2`** (`contracts/option_intent_v2.ark`): Bilateral `finalize()`, `cancel()`, `cancelAuto()` / `cancelCltv()`, and `unilateral()`.
- **`OptionVaultV4`** (`contracts/option_vault_v4.ark`): `settle()` (primary DIA), `settleDiaBackup()` (`expiry + 6h` via `oracleB` or `oracleC`), cooperative `close()`, `reboard()`, `refund()` (`>= 7d`), `refundBackup()`, and `unilateral()`.

Run `pnpm check:contracts` to verify all 7 compiled `.artifact.json` files match their `.ark` sources byte-for-byte.

---

## Pricing & Risk Guards

- **Standalone borrower/operator recovery (`scripts/recovery/recover.mjs`, `docs/recovery.md`):** Relocated from `arkade-derivatives` so borrowers and desks can inspect and execute permissionless intent cancels, matched-pair burns, and 2-of-3 quorum maturity redemptions directly from public JSON receipts (dry-run by default with `--execute` opt-in).
- **Shared derivatives pricing & explicit rounding parity (`protocol/pricing.ts`, `protocol/deribit.ts`, `desk/ncl-pricing.ts`):** Delegates Black-76 pricing and series payoff math to `@arkade-os/derivatives-pricing@0.2.0-rc.2`, interpolating Deribit live OTM put/call total variance (`30s` cache, `5m` stale fallback) and flooring carry at `max(DESK_FUNDING_RATE, marketCarryRate)`. Applies `DESK_FINANCING_SPREAD_BPS` annualized on strike and `DESK_EXTRINSIC_SPREAD_BPS` on extrinsic option legs, guaranteeing `repayment >= loan`. Uses `"truncate"` rounding on `ncl_v1` (pinned by `protocol/ncl-compat.test.ts`) and canonical `"half_up"` rounding on `series_native_v1` so desk quotes and `protocol/ncl-native-verify.ts` match to the exact cent and APR.
- **Spot & basis checks (`desk/guards.ts`, `desk/spot.ts`):** Refuses quotes if DIA spot is older than `90s` or diverges from live exchange spot (`Coinbase`, `Kraken`, `Binance`, `Deribit`) by more than `100` bps (`1.00%`).
- **Net exposure & float reservation (`desk/ncl-catalog.ts`, `desk/ncl-handler.ts`):**
  - Enforces per-series `DESK_STRIKE_CAP` and book-wide `DESK_TOTAL_CAP` against **live net Short exposure** (`max(0, deskShort - deskLong)` read from batched indexer VTXOs with a 10s cache and SQLite fallback), so early exits and paired burns immediately free capacity.
  - Reserves pure Bitcoin outlay across open Rail A quotes and early exit quotes, plus Rail B USD outlay (`activeOpenUsdOutlayUnits`), and caps `max_loan_cents` on `GET /v1/ncl/series` to the smaller of `DESK_COLLATERAL_MAX_ADVANCE_CENTS` and live free float.
  - Supports `replace_quote_id` so switching repayment modes or refreshing quotes releases the caller's prior reservation atomically.
- **Oracle peer-quorum & low-S hardening (`oracle/service.ts`, `oracle/store.ts`, `oracle/conflicts.ts`, `settle/option-oracle.ts`):** Followers query all pinned HTTPS peers (`https://origin#<64-hex-pubkey>`) concurrently, stagger adoption/wait timers (`oracle-a` primary -> `oracle-b` -> `oracle-c`), enforce strict low-S DIA verification via `@arkade-os/derivatives-sdk`, retain signed fixings for 40 days (exceeding the 30-day emergency window), and persist split-view equivocation halts in SQLite (`refuse_conflicting_fixing` trigger) across restarts.
- **Privacy in quote logs (`desk/ncl-handler.ts`):** Caller keys are pseudonymized with an ephemeral per-process random-salt HMAC (`ck:<16-hex>`) before writing to SQLite (`ncl_quote_events`, `ncl_open_quotes`, `ncl_exit_quotes`), while raw IP keys stay strictly in memory for rate limiting.

---

## NCL V1 Lifecycle & Upkeep

1. **Series publish & audit:** Operator runs `scripts/ncl-seed-mutinynet-grid.ts` (or `ncl-seed-mainnet-grid.ts`) to create genesis lanes, burn the placeholder pair, bind lanes to `NclMintV1`, and register each series via loopback `POST /v1/ncl/admin/series` (which requires `verifyNclSeriesLive` to pass against the arkd indexer).
2. **Loan open:** Wallet fetches `GET /api/v1/ncl/series`, requests a preview then a firm `POST /api/v1/ncl/quote` (auto-selecting Rail B `usd` when the wallet's pinned USD asset matches `usd_asset_id`, or Rail A `btc` + verified Satora VHTLC on mainnet), locally audits the series and verifies the quote, and funds `NclOpenIntentV1`. `NclDeskRunner` leases a free mint lane and executes `buildNclAtomicOpen`.
3. **Early repayment & rebalance:** Borrower requests `POST /api/v1/ncl/exit/quote` (`usd_repay` or `cashless`) and funds `NclExitIntentV1`. `NclDeskRunner` fills the exit and automatically burns matched Long + Short inventory (`rebalancePairedTokens`) back into pure Bitcoin float.
4. **VTXO renewal (`ncl_v1` and `series_native_v1`):**
   - **`ncl_v1` (permissionless):** The desk and standalone keeper submit separate vault and mint batches through `@arkade-os/sdk@0.5.22`, counting a renewal only after verifying the original inputs and replacement VTXOs against the same commitment (script, value, assets, and extended expiry). Nonzero renewal fees stop V1 submission fail-closed.
   - **`series_native_v1` (authorized 1-of-2 keeper):** Uses `infra/keeper/` (`SeriesRenewalKeeper`, `createArkadeRenewalSubmitter`, `recoverSeriesRenewal`) backed by `SQLiteBatchRegistrationRepository` and CEL intent-fee funding from the desk's pure-Bitcoin fee wallet. Desk startup refuses to boot (`resolveNativeKeeperAuth`) whenever `NCL_ENABLE_NATIVE_SERIES=1` is enabled or the catalog holds registered native series without a valid `NCL_NATIVE_KEEPER_KEY`.
   - Use one writer per SQLite store, preserve signed proofs under `renewals/` or `keeper-renewals/` across restarts, and inspect original proofs and Operator records before acting on an unresolved batch round.
5. **Maturity redemption:** Once `now >= expiry + 60s` and 2 of 3 oracles agree on one canonical DIA fixing:
   - Borrowers redeem their Long tokens from the wallet (`redeemAtMaturity`).
   - `NclDeskRunner.redeemMaturedShorts()` automatically merges fragmented vault VTXOs (`NclVaultV1.merge`, up to 4 merges per tick), redeems the desk's Short tokens into pure Bitcoin float, records every redemption in `ncl_redemptions`, and applies capped retry backoff (`30s..300s`) with operational alerts if quorum fails to form or redemption fails repeatedly.

---

## HTTP API Reference

All public routes are served by `scripts/server.mjs` with `cache-control: no-store` and strict security headers.

### Public NCL V1 Routes

| Method & Path | Description |
|---|---|
| `GET /healthz` | Service health (`ok`, `mode`, `network`, `stage`, `oracleAgeS`, `oracleStale`). |
| `GET /api/v1/ncl/series` | Active series catalog with live indicative LTV, APR, advance per Bitcoin, `usd_asset_id`, `max_loan_cents`, and `draining` (supports `?include_expired=1`, `?include_paused=1`). |
| `GET /api/v1/ncl/series/:seriesId` | Single series metadata plus live vault total and free lane count. |
| `POST /api/v1/ncl/quote` | Loan opening RFQ (`preview: true` or firm booking; Rail A `btc` or Rail B `usd`; supports `payout_pk_script`, pinned `payout_amount`, `min_coin_expiry`, and `replace_quote_id`). |
| `GET /api/v1/ncl/quote/:quoteId` | Current status of a booked open quote (`open`, `filled`, `expired`, `fill_txid`). |
| `POST /api/v1/ncl/exit/quote` | Early exit RFQ (`mode: "usd_repay"` or `"cashless"`; `preview: true` or firm booking; supports `replace_quote_id`). |
| `GET /api/v1/ncl/exit/quote/:quoteId` | Current status of a booked exit quote. |
| `GET /api/v1/oracle/prices` / `GET /api/v1/oracle/fixing` | Recent DIA BTC/USD samples and canonical signed fixing (`?expiry=<unix-sec>`). |

### Market Maker Console Admin API (`/api/v1/ncl/admin/*`)

| Method & Path | Auth Role | Public Proxy Default | Description |
|---|---|---|---|
| `GET /api/v1/ncl/admin/status` | `read` or `write` | Allowed (`CONSOLE_ORIGINS`) | Health strip & Liquidity/Upkeep snapshot: quoting status & blockers, exchange/DIA spot + basis, Deribit surface/forward age, 3-oracle health, pure Bitcoin & USD float (total/reserved/free), per-series lanes & coin renewal telemetry, keeper heartbeats, and open alerts. |
| `GET /api/v1/ncl/admin/quotes` | `read` or `write` | Allowed (`CONSOLE_ORIGINS`) | Filterable quote event stream (`window_s`, `series_id`, `event_type`, `rail`, `before_id`, `limit`) plus 24-hour summary and refusal breakdown by reason. |
| `GET /api/v1/ncl/admin/exposure` | `read` or `write` | Allowed (`CONSOLE_ORIGINS`) | Net per-series Short exposure, vault totals, cap usage, net USD advanced, amount owed at maturity, breakeven price, maturity Bitcoin at current spot, and ledger drift (`?include_expired=1`). |
| `GET /api/v1/ncl/admin/maturity` | `read` or `write` | Allowed (`CONSOLE_ORIGINS`) | Expiries grouped with per-oracle fixing status, 2-of-3 quorum convergence, Short/Long payouts per Bitcoin, desk Short redemption history, and borrower Long outstanding/holder counts. |
| `POST /api/v1/ncl/admin/keeper/heartbeat` | `keeper`, `read`, or `write` | Allowed | Liveness heartbeat from standalone `scripts/ncl-keeper.ts` instances. |
| `POST /api/v1/ncl/admin/series/:seriesId/state` | `write` only | Loopback-only (`403`) | Toggle `accepting_opens` (pauses only new open quotes while keeping fills, exits, and renewals live) or `active`. |
| `POST /api/v1/ncl/admin/drain` | `write` only | Loopback-only (`403`) | Toggle global drain mode. |
| `POST /api/v1/ncl/admin/maturity/:seriesId/redeem` | `write` only | Loopback-only (`403`) | Manually force-trigger desk Short redemption for a matured series (bypasses retry backoff). |
| `POST /api/v1/ncl/admin/series` | `write` only | Loopback-only (`403`) | Register a live-audited NCL series (`verifyNclSeriesLive` required). |

### Legacy V4 Public Routes

`GET /api/v1/info`, `POST /api/v1/rfq`, `GET /api/v1/rfq/:rfqId`, `GET /api/v1/positions`, `POST /api/v1/positions/:rfqId/{reboard,settle,refund}`, `POST /api/v1/close-rfq`, and `POST /api/v1/close-rfq/:closeId/execute`.

---

## Market Maker Console & Security Model

### Contract guarantees vs. operational assumptions

| Enforced by Arkade Script | Relies on desk, oracle, or Operator operation |
|---|---|
| Exact Taproot continuation scripts (`OP_TUNNEL`), Bitcoin and asset conservation, 1:1 `Long`/`Short` mint and burn symmetry, dust remainders, and permissionless post-deadline intent refunds (`cancel` / `cancelCltv`). | DIA Lasernet uptime, accurate exchange spot and Deribit IV feeds, and independent operation of the three oracle signers. |
| Valid low-S DIA EIP-712 print inside `[expiry, expiry + 60]` co-signed by 2-of-3 pinned oracle keys (`NclVaultV1` / `SeriesVault`), plus explicit `program_version` separation between `ncl_v1` and `series_native_v1`. | Independent wallet verification of all pinned keys (oracles, guardians, and native keepers) and live indexer completeness (`verifyNclSeriesLive` / `verifySeriesLive`) before funding. |
| Zero-custody renewal (`reboard` preserves script, value, and `controlAsset`), plus 30-day 2-of-2 guardian `emergencyExit` / `emergencySweep` on pooled vaults and mint lanes. | Arkade Operator, signer, and indexer availability for offchain fills, renewals, and standalone recovery, plus the two cold guardians (`backup_pk_a` + `backup_pk_b`) for L1 emergency sweeps. |

- **Zero signing access in the console:** `DESK_KEY`, `ORACLE_KEY`, and `NCL_NATIVE_KEEPER_KEY` stay strictly inside the desk server container and `/data` volume. No API exposes keys or raw signing.
- **Three distinct bearer tokens (validated with `timingSafeEqual`, minimum 16 chars, pairwise distinct):**
  - `DESK_ADMIN_READ` — Read-only telemetry token for Console V1 (`GET /api/v1/ncl/admin/{status,quotes,exposure,maturity}`).
  - `DESK_ADMIN` — Write/operator token kept strictly server-side/CLI (never put in a browser).
  - `KEEPER_TOKEN` — Scoped strictly to `POST /api/v1/ncl/admin/keeper/heartbeat`.
- **Fail-closed origin-pinned proxy (`scripts/console-proxy.mjs`):**
  - Public `/api/v1/*` routes **never** forward `Authorization`.
  - `/api/v1/ncl/admin/*` strips `Authorization` and omits `Access-Control-Allow-Origin` unless `CONSOLE_ORIGINS` is configured (Bitcoin mainnet requires `https://` origins only; non-mainnet also permits loopback `http://`).
  - Console V1 defaults to **read-only** over the public proxy (`access-control-allow-methods: GET, OPTIONS`); write `POST` admin routes return `403` unless `CONSOLE_ALLOW_WRITES=1` (and `ALLOW_PROXY_SERIES_REGISTER=1` for series registration) is explicitly set.
  - Per-IP auth-failure throttling (`10` failures/min -> `429`) and read/write rate limits apply at the proxy.
- **Operational alert webhook (`ALERT_WEBHOOK_URL`, `protocol/alerts.ts`):** Sends deduplicated JSON alerts (5-minute per-alert-ID cooldown) for `urgent_expiry`, `oracle_equivocation`, `quorum_missing`, `redemption_failed`, `float_shortfall`, and sustained `quoting_blocked` (also surfaced in `GET /v1/ncl/admin/status` alongside `keeper_stale`).

---

## Configuration & Environment Variables

### Supervisor, Network & Console Proxy

| Variable | Default | Description |
|---|---|---|
| `NETWORK` | `mutinynet` | `bitcoin` (or `mainnet`), `mutinynet`, `regtest`, `testnet`, `signet`. |
| `ORACLE_ONLY` | `false` | Set `1`/`true` to run strictly as a standalone DIA oracle / backup relayer. |
| `PORT` | `4180` | Public HTTP proxy listen port. |
| `LENDING_DATA_DIR` | `~/.lending-server` (Docker: `/data`) | Persistent data volume root. |
| `TRUST_PROXY_HOPS` | `1` | Reverse proxy hops to strip from `X-Forwarded-For` (`2` on Railway). |
| `ARK_URL` / `EMULATOR_URL` / `EXECUTOR_URL` | Profile default | Override Arkade server, emulator, or `executord` endpoints (`EXECUTOR_URL=none` disables delegation). |
| `CONSOLE_ORIGINS` | *Unset (closed)* | Comma-separated allowed console origins (e.g. `https://lending-console-production.up.railway.app`). Mainnet rejects non-HTTPS origins. |
| `CONSOLE_ALLOW_WRITES` | `false` | Keep unset for read-only Console V1; set `1` only behind operator auth if proxying write controls. |
| `ALLOW_PROXY_SERIES_REGISTER` | `false` | Keep unset so `POST /api/v1/ncl/admin/series` stays loopback-only. |
| `ALERT_WEBHOOK_URL` | *Unset* | HTTPS webhook endpoint (loopback HTTP allowed locally) for deduplicated desk/oracle/keeper operational alerts. |

### Keys, Auth Tokens & Oracle Quorum

| Variable | Required on Mainnet | Description |
|---|---|---|
| `DESK_KEY` | Yes | 64-hex private key for the desk's hot Arkade float wallet. |
| `ORACLE_KEY` | Yes | 64-hex private key for primary DIA fixing co-signature (distinct from `DESK_KEY`). |
| `ORACLE_ADMIN` | Yes (`>= 16` chars) | Loopback admin bearer token for oracle intent ingestion (also fallback for `DESK_ADMIN`). |
| `DESK_ADMIN` | Optional | Write admin bearer token for loopback/CLI mutations (defaults to `ORACLE_ADMIN`). |
| `DESK_ADMIN_READ` | Optional | Read-only bearer token (`>= 16` chars, must differ from `DESK_ADMIN`) for Console V1. |
| `KEEPER_TOKEN` | Optional | Dedicated bearer token (`>= 16` chars, must differ from `DESK_ADMIN`) for standalone keeper heartbeats. |
| `ORACLE_B_PUBKEY` / `ORACLE_C_PUBKEY` | Yes (auto NUMS off-mainnet) | 64-hex x-only pubkeys of the two independent backup DIA oracles. |
| `BACKUP_ORACLE_URLS` | Yes | Comma-separated HTTPS origins of `oracle-b` and `oracle-c`. |
| `BACKUP_EMULATOR_PUBKEY` / `BACKUP_B_PUBKEY` | Yes | Distinct 64-hex x-only cold recovery pubkeys (`backup_pk_a` / `backup_pk_b`). |
| `PEER_ORACLE_URLS` | Recommended on `oracle-b` / `oracle-c` | Comma-separated `https://origin#<64-hex-pubkey>` entries for staggered 3-oracle peer-quorum convergence. |
| `PEER_ADOPT_DELAY_S` / `PEER_WAIT_S` | `0` / `15` | Staggered peer-adoption delay and local-fallback wait seconds (e.g. `oracle-b`: `0`/`15`, `oracle-c`: `10`/`45`). |

### NCL V1, Native Series, Pricing & Risk Limits

| Variable | Default | Description |
|---|---|---|
| `NCL_ENABLED` | `true` | Enable NCL series catalog, quoting, runner, and admin APIs (`0`/`false` disables). |
| `NCL_ENABLE_NATIVE_SERIES` | `false` (`0`) | Opt-in flag enabling registration and quoting of native `series_native_v1` series (requires `NCL_NATIVE_KEEPER_KEY`). Existing registered native series remain serviced even if rolled back to `0`. |
| `NCL_NATIVE_KEEPER_KEY` | *Unset* | 64-hex hot keeper secret (`keeper_pk_a` or `keeper_pk_b`) for native `series_native_v1` renewals. Required fail-closed whenever `NCL_ENABLE_NATIVE_SERIES=1` or any native series is registered in SQLite. |
| `NCL_NATIVE_KEEPER_IDX` | `0` | Keeper slot index (`0` or `1`) matching `NCL_NATIVE_KEEPER_KEY`. |
| `NCL_USD_ASSET_ID` / `NCL_USD_DECIMALS` | *Unset* / `2` | Native Arkade USD asset ID (e.g. Mutinynet `USDT-W`) enabling Rail B opens and `usd_repay` early exits. |
| `NCL_RENEWAL_WINDOW_S` | `259200` (`3d`) | Window before VTXO expiry to submit permissionless vault & mint-lane `reboard` intents. |
| `DESK_FUNDING_RATE` | *Required* | Annualized USD funding rate floor in `(0, 1]` (e.g. `0.02` = 2%/yr). |
| `DESK_BTC_FUNDING_RATE` | `0` | Optional annualized Bitcoin inventory carry rate. |
| `DESK_FINANCING_SPREAD_BPS` / `DESK_EXTRINSIC_SPREAD_BPS` | `150` / `1000` | Annualized financing spread on strike and extrinsic option spread (bps). |
| `DESK_COLLATERAL_MAX_ADVANCE_CENTS` | `500000` (`$5,000`) | Per-loan USD advance cap in cents (`50000` = `$500`). |
| `DESK_COLLATERAL_MIN` | Mainnet `1000000` / Testnet `10000` | Minimum collateral in sats (bounded on mainnet by `vtxoMaxAmount`). |
| `DESK_STRIKE_CAP` / `DESK_TOTAL_CAP` | Profile max / `10×` max | Per-series and total book open exposure caps in sats (net of exits and burns on NCL). |
| `DESK_MIN_TENOR_S` / `DESK_COLLATERAL_MAX_TENOR_S` | `300` / `18144000` (`210d`) | Allowed tenor bounds in seconds. |
| `DESK_DRAIN` | `false` | Refuse new quotes while continuing fills, exits, burns, renewals, and redemptions. |
| `DESK_VOL` | *Unset* (live Deribit) | Fixed IV override for local testing/regtest only. |

---

## Local Development & Testing

**Prerequisites:** Node.js `>= 22.12`, `pnpm`, and Go (only required for `pnpm test:vm`).

```bash
pnpm install
pnpm typecheck          # TypeScript check (tsc --noEmit)
pnpm check:contracts    # Verify all 7 local V1/V4 .artifact.json files match .ark sources
pnpm test               # Full Node unit & integration suite (133 tests across protocol, oracle, desk, infra, scripts/recovery)
pnpm test:vm            # Go ark-lib / emulator VM parity tests (11 tests across NCL V1 + V4)
pnpm compile:contracts  # Recompile local .ark sources to .artifact.json (only when intentionally updating contracts)
```

### Pinned `@arkade-os/derivatives-*` Archives (`0.2.0-rc.3`)

`vendor/` pins all three browser-safe archives from [`brg444/arkade-derivatives`](https://github.com/brg444/arkade-derivatives) along with `.sha256` digests verified via `cd vendor && shasum -a 256 -c *.sha256`:

- `arkade-os-derivatives-contracts-0.2.0-rc.3.tgz` (`c005f5fe59a44c3face867f8d19ffc072f5a527ed2c23d3b9c9737835cdc675c`)
- `arkade-os-derivatives-pricing-0.2.0-rc.3.tgz` (`ed8fa94f5c62767315c4d96a3591b6951be04f97798a02393662c235e1c24913`)
- `arkade-os-derivatives-sdk-0.2.0-rc.3.tgz` (`53384d2bee132d40330b6d543f39714b136d297bfe3232ce8329e29e249d73fb`)

The desk preserves its own commercial spreads, truncates `ncl_v1` repayment and cap amounts to whole cents (pinned by [protocol/ncl-compat.test.ts](protocol/ncl-compat.test.ts)), and uses canonical half-up rounding on `series_native_v1` matching [protocol/ncl-native-verify.ts](protocol/ncl-native-verify.ts).

### Local Regtest Suites (`V1` Renewal & Native Two-Process Qualification)

- **V1 renewal (`pnpm test:renewal`):** Start an isolated `arkd v0.9.27` regtest with the emulator on localhost ports `7070`, `7073`, and `13901`, then run `NCL_LOCAL_REGTEST=1 pnpm test:renewal` against the matching Docker context. Spends `10,330` regtest sats and verifies both V1 replacements, including recovery after losing the finalization reply.
- **Native `series_native_v1` qualification (`pnpm test:native-regtest`):** Runs [scripts/native-qualification/run-qualification.ts](scripts/native-qualification/run-qualification.ts) against a disposable `colima-deriv-ci-*` `arkd v0.9.27` stack, exercising separate desk and borrower wallet processes, 3 local DIA oracles, positive-fee keeper renewals, maturity redemption, and crash recovery.

### Live Mutinynet Scripts

These scripts enforce `ark.getInfo().network === "mutinynet"` and refuse to run on Bitcoin mainnet:

```bash
# Full short-expiry 3-oracle lifecycle E2E (genesis, cancelCltv, atomic open, separated reboard,
# read-token admin API verification, 3-oracle quorum convergence, automated runner Short redemption, cleanup)
node --experimental-strip-types --experimental-eventsource scripts/ncl-lifecycle-mutinynet-e2e.ts

# Seed the standardized 12-series Mutinynet grid (3 expiries × 2 Strike 1 × [uncapped, $80k cap])
DESK_URL=https://lending-mutinynet-production.up.railway.app \
BACKUP_B_PUBKEY=<64-hex> \
node --experimental-strip-types scripts/ncl-seed-mutinynet-grid.ts
```

---

## Running & Deployment

### Local Mutinynet (All-in-One)

```bash
NETWORK=mutinynet \
NCL_ENABLED=1 \
DESK_FUNDING_RATE=0.02 \
DESK_COLLATERAL_MAX_ADVANCE_CENTS=500000 \
pnpm server
```

On non-mainnet networks, missing `DESK_KEY` / `ORACLE_KEY` are auto-generated under `$LENDING_DATA_DIR/keys.json`. Fund the printed `tark1...` desk address to move `/healthz` from `stage: "fund-desk"` to `stage: "ready"`.

### Standalone Keyless NCL Keeper

Run on an independent host/cloud so vault collateral and mint-lane renewal never depends on a single desk process:

```bash
DESK_URL=https://lending-mutinynet-production.up.railway.app \
NETWORK=mutinynet \
KEEPER_TOKEN=<dedicated-keeper-token> \
ALERT_WEBHOOK_URL=https://hooks.example.com/... \
pnpm ncl:keeper
```

### Standalone Backup DIA Oracle (`oracle-b` / `oracle-c`)

```bash
ORACLE_ONLY=1 \
NETWORK=bitcoin \
ORACLE_KEY=<64-hex> \
ORACLE_ADMIN=<32+ char token> \
PEER_ORACLE_URLS=https://<primary>#<pubA>,https://<oracle-c>#<pubC> \
PEER_ADOPT_DELAY_S=0 \
PEER_WAIT_S=15 \
pnpm server
```

### Docker

```bash
docker build -t lending .
docker run --rm -p 4180:4180 -v lending-data:/data \
  -e NETWORK=mutinynet \
  -e DESK_FUNDING_RATE=0.02 \
  lending
```

### Bitcoin Mainnet

See **[MAINNET.md](./MAINNET.md)** for the full Railway service topology, 6-key custody table, capped smoke-test checklist, and wallet rollout steps.

```bash
pnpm mainnet:preflight                # Read-only check of arkade.computer, emulator, executor, DIA, Deribit, Satora
pnpm mainnet:keygen -- --out ~/keys   # Offline keygen for all mainnet keys + Railway/wallet env blocks
```

---

## Persistence & Operations

- **Persistent volume (`LENDING_DATA_DIR`, `/data` in Docker):**
  - `desk/ncl.sqlite` — NCL V1 catalog and audit ledger (`ncl_series`, `ncl_open_quotes`, `ncl_exit_quotes`, `ncl_quote_events` with 30-day pruning, and `ncl_redemptions`).
  - `oracle/oracle.sqlite` — DIA price history and anti-equivocated canonical fixings (SQLite WAL).
  - `desk/book.json` & `desk/positions.json` — Legacy V4 RFQ records and filled vaults watched by the keyless settler.
  - `desk/wallet/` — Arkade SDK SQLite wallet, contract, and intent state.
  - `desk/own-vaults/` & `settler/` — Idempotent V4 settlement progress logs.
- **Pausing & maintenance:**
  - Pause new opens on one NCL series without stopping fills, early exits, or lane renewals via loopback `POST http://127.0.0.1:8788/v1/ncl/admin/series/:seriesId/state` with `{"accepting_opens": false}`.
  - Drain all new quotes globally via `DESK_DRAIN=1` or loopback `POST http://127.0.0.1:8788/v1/ncl/admin/drain` with `{"draining": true}`.
- **Mainnet float sizing:** `arkade.computer` enforces `vtxoMaxAmount = 50,000,000` sats (`0.50 Bitcoin`). Split larger desk balances across multiple `<= 0.45 Bitcoin` VTXOs so fills always have eligible inputs.
- **Monitoring:** Connect the read-only Market Maker Console to `GET /api/v1/ncl/admin/{status,quotes,exposure,maturity}`, set `ALERT_WEBHOOK_URL`, and monitor `GET /healthz` across the desk and backup oracles.
