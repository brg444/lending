# Standalone Recovery Guide

[scripts/recovery/recover.mjs](../scripts/recovery/recover.mjs) inspects and spends `arkade-derivatives` contracts directly against an Arkade Operator (`arkd`) and indexer, without requiring any lending desk, web UI, or application database.

Keep the complete public JSON receipt for each series and funded escrow intent (`order-intent`, `series-open-intent`, or `series-exit-intent`). Receipts contain only public constructor terms and pinned script hashes — never store private keys inside a receipt.

All state-changing commands **preview only** unless `--execute` is supplied. Passing `--out <file>` writes the public result with `O_EXCL` and refuses to overwrite an existing file so submitted transaction IDs are never clobbered.

## 1. Inspect live state

```sh
node scripts/recovery/recover.mjs inspect --receipt series.json --user-pk <64-hex-xonly-pubkey>
node scripts/recovery/recover.mjs inspect --receipt open-intent.json
```

`inspect` reconstructs the Taproot scripts locally from the receipt, verifies `operatorKey` and `exitDelay` against `/v1/info`, and queries the indexer for live spendable VTXOs.

## 2. Refund an expired escrow intent (no private key required)

`OrderIntent`, `SeriesOpenIntent`, and `SeriesExitIntent` refunds after `deadline` are permissionless: the contract tunnels 100% of remaining Bitcoin and assets directly back to the committed `userScript`.

```sh
# Dry-run preview (CLTV locktime refund)
node scripts/recovery/recover.mjs cancel --receipt open-intent.json

# Broadcast after deadline
node scripts/recovery/recover.mjs cancel --receipt open-intent.json --execute --out cancel-result.json
```

Pass `--wall-clock` to use the wall-clock `cancel` leaf instead of `cancelCltv`.

## 3. Burn matched Long + Short tokens without an oracle

Anyone holding equal quantities of Long and Short tokens from the same series issuance can release `1` sat per pair directly from `SeriesVault` at any time, before or after maturity:

```sh
node scripts/recovery/recover.mjs burn \
  --receipt series.json \
  --qty 100000 \
  --key-file /secure/holder-key.hex \
  --execute --out burn-result.json
```

## 4. Redeem matured tokens with a 2-of-3 oracle fixing

After `expiry + 60s`, holders redeem Long or Short tokens by supplying a `quorum.json` file containing the pinned DIA Lasernet print and two distinct oracle Schnorr signatures. The CLI verifies both the DIA ECDSA signature (`resolveDiaKey`) and both Schnorr signatures against the receipt's pinned oracle keys before building the transaction.

```sh
node scripts/recovery/recover.mjs redeem \
  --receipt series.json \
  --side long \
  --qty 100000 \
  --fixing quorum.json \
  --key-file - < /secure/holder-key.hex \
  --execute --out redeem-result.json
```

Never pass private keys on the command line; always use `--key-file <path>` or redirected stdin (`--key-file -`).

## Operational limits

- **Operator and indexer availability:** Offchain cancels, burns, and redemptions require a reachable Arkade Operator and indexer. If a submission times out or returns a network error, inspect live indexer state and the saved `--out` result rather than blindly resubmitting.
- **Unilateral onchain recovery:** Single-holder escrow intents (`OrderIntent`, `SeriesOpenIntent`, `SeriesExitIntent`, `OptionIntent`) include a `unilateral` tapscript leaf after `operatorExitDelay`. Pooled `SeriesVault` and `SeriesMint` coins have no single-holder unilateral leaf; onchain fallback uses the 2-of-2 guardian `emergencySweep` leaf after `emergencyDelay` (`>= 30` days), so holders rely on the pinned guardians (`backupPkA + backupPkB`) for that emergency path.
