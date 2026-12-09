# Lending — Collateral-Funded Bitcoin Advance Desk

Standalone ArkadeScript + TypeScript backend for collateral-funded BTC/USD advances (`OptionIntentV2` + `OptionVaultV4`, kinds `0` uncapped and `7` capped upside, cooperative early settle, DIA BTC/USD fixing oracle, and keyless V4 settler).

## Architecture

- **`contracts/`** — `OptionIntentV2` and `OptionVaultV4` ArkadeScript sources (`payoffs_v4.ark`, `dia_csfs.ark`), compiled artifacts, and Go `ark-lib` / emulator VM parity tests (`contracts/go/v4_collateral_test.go`).
- **`protocol/`** — B76 parity pricing + Deribit live IV/forward curve, V4 Taproot binding, witness-masked `ArkadeTapSighash` early-close signing, DIA EIP-712 verification, and `executord` templates.
- **`oracle/`** — Stateless DIA BTC/USD fixing oracle (SQLite WAL, anti-equivocation). Also runs standalone with `ORACLE_ONLY=1` for independent mainnet backup relayers (`oracle-b` / `oracle-c`).
- **`desk/`** — HTTP-only RFQ, fill, and cooperative early-close desk (`GET /api/v1/info`, `POST /api/v1/rfq`, `POST /api/v1/close-rfq`, `POST /api/v1/close-rfq/:closeId/execute`).
- **`settle/`** — Keyless V4 settler with primary DIA fixing and Tier-1 `settleDiaBackup` after expiry + 6h (`BACKUP_ORACLE_URLS`).

## Development & Tests

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm test:vm
```

## Running Locally / Railway

### Mutinynet (all-in-one desk + oracle + settler)
```bash
NETWORK=mutinynet \
DESK_FUNDING_RATE=0.05 \
DESK_COLLATERAL_MAX_ADVANCE_CENTS=500000 \
pnpm server
```

### Bitcoin Mainnet
See [MAINNET.md](./MAINNET.md) for the full 3-service Railway topology, key custody table, capped smoke-test checklist, and wallet `VITE_ADVANCE_*` rollout steps.

Quick commands:
```bash
pnpm mainnet:preflight                # Read-only check of arkade.computer, emulator, executor, DIA, Deribit, Satora
pnpm mainnet:keygen -- --out ~/keys   # Offline keygen for all 5 mainnet keys + copy-paste Railway/wallet env blocks
```

Mainnet fails closed unless all independent keys and backup relayers are provided:
- `NETWORK=bitcoin`
- `DESK_KEY` (64-hex private key)
- `ORACLE_KEY` (64-hex private key, distinct from `DESK_KEY`) + `ORACLE_ADMIN` (≥16 chars)
- `BACKUP_EMULATOR_PUBKEY` (64-hex x-only cold backup key)
- `ORACLE_B_PUBKEY` and `ORACLE_C_PUBKEY` (two independent backup DIA relayers)
- `BACKUP_ORACLE_URLS=https://oracle-b...,https://oracle-c...`
- `DESK_FUNDING_RATE` (e.g. `0.02`) and `DESK_COLLATERAL_MAX_ADVANCE_CENTS` (e.g. `50000` for `$500` smoke test, `500000` for `$5,000` cap)

### Standalone Backup DIA Relayer (`oracle-b` / `oracle-c`)
Deploy this exact same image with:
```bash
ORACLE_ONLY=1 NETWORK=bitcoin ORACLE_KEY=<64-hex> ORACLE_ADMIN=<token>
```
