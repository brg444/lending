import {
  arkade,
  asset,
  EmulatorPacket,
  Extension,
  Intent,
  type ExtensionPacket,
} from "@arkade-os/sdk";

import { encodeWitness } from "./cospend.ts";
import { compressedEvenKeyHex, scriptNumHex, type Delegation } from "./executor.ts";
import { bytesToHex } from "./hex.ts";
import type { BoundNclExitIntent, BoundNclOpenIntent, BoundNclSeries } from "./ncl-contracts.ts";

const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset;

/**
 * Flatten composite `ScriptPubKey` and `AssetId` constructor inputs into primitives for `executord`.
 */
export function nclExecutorArtifact(artifact: arkade.ContractArtifact): Record<string, unknown> {
  const raw = artifact as unknown as { constructorInputs?: { name: string; type: string }[] };
  return {
    ...raw,
    constructorInputs: (raw.constructorInputs ?? []).flatMap((input) => {
      if (input.type === "ScriptPubKey") {
        return [
          { name: `${input.name}.program`, type: "bytes32" },
          { name: `${input.name}.version`, type: "int" },
        ];
      }
      if (input.type === "AssetId") {
        return [
          { name: `${input.name}.txid`, type: "bytes32" },
          { name: `${input.name}.gidx`, type: "int" },
        ];
      }
      return [input];
    }),
  };
}

export function reboardNclVaultTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return {
    format: "template/v1",
    type: "proof",
    variables: {
      strike1: "int",
      strike2: "int",
      expiry: "int",
      long_txid: "bytes32",
      long_gidx: "int",
      short_txid: "bytes32",
      short_gidx: "int",
      oracle_pk: "pubkey",
      oracle_b_pk: "pubkey",
      oracle_c_pk: "pubkey",
      backup_pk_a: "pubkey",
      backup_pk_b: "pubkey",
      emergency_delay: "int",
    },
    inputs: [
      {
        name: "vault",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            strike1: "<strike1>",
            strike2: "<strike2>",
            expiry: "<expiry>",
            "longAsset.txid": "<long_txid>",
            "longAsset.gidx": "<long_gidx>",
            "shortAsset.txid": "<short_txid>",
            "shortAsset.gidx": "<short_gidx>",
            oraclePk: "<oracle_pk>",
            oracleB: "<oracle_b_pk>",
            oracleC: "<oracle_c_pk>",
            backupPkA: "<backup_pk_a>",
            backupPkB: "<backup_pk_b>",
            emergencyDelay: "<emergency_delay>",
          },
        },
        spend: { function: "reboard", leaf: "reboard" },
      },
    ],
    outputs: [
      {
        name: "renewed",
        value: { from: "vault" },
        locking: { from: "vault" },
      },
    ],
    packets: { unmatched: "drop" },
    delegation: {
      schedule: {
        vault: { before_expiry_seconds: Number(renewalWindowSeconds) },
      },
    },
  };
}

export function reboardNclVaultDelegation(templateId: string, series: BoundNclSeries): Delegation {
  return {
    templateId,
    variables: {
      strike1: scriptNumHex(series.vaultArgs.strike1 as bigint),
      strike2: scriptNumHex(series.vaultArgs.strike2 as bigint),
      expiry: scriptNumHex(series.vaultArgs.expiry as bigint),
      long_txid: bytesToHex(series.vaultArgs["longAsset.txid"] as Uint8Array),
      long_gidx: scriptNumHex(series.vaultArgs["longAsset.gidx"] as bigint),
      short_txid: bytesToHex(series.vaultArgs["shortAsset.txid"] as Uint8Array),
      short_gidx: scriptNumHex(series.vaultArgs["shortAsset.gidx"] as bigint),
      oracle_pk: compressedEvenKeyHex(series.vaultArgs.oraclePk as Uint8Array),
      oracle_b_pk: compressedEvenKeyHex(series.vaultArgs.oracleB as Uint8Array),
      oracle_c_pk: compressedEvenKeyHex(series.vaultArgs.oracleC as Uint8Array),
      backup_pk_a: compressedEvenKeyHex(series.vaultArgs.backupPkA as Uint8Array),
      backup_pk_b: compressedEvenKeyHex(series.vaultArgs.backupPkB as Uint8Array),
      emergency_delay: scriptNumHex(series.vaultArgs.emergencyDelay as bigint),
    },
  };
}

export function reboardNclMintTemplate(artifactId: string, renewalWindowSeconds = 86_400n) {
  return {
    format: "template/v1",
    type: "proof",
    variables: {
      control_txid: "bytes32",
      control_gidx: "int",
      long_txid: "bytes32",
      long_gidx: "int",
      short_txid: "bytes32",
      short_gidx: "int",
      vault_program: "bytes32",
      expiry: "int",
      backup_pk_a: "pubkey",
      backup_pk_b: "pubkey",
      emergency_delay: "int",
    },
    inputs: [
      {
        name: "mint",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            "controlAsset.txid": "<control_txid>",
            "controlAsset.gidx": "<control_gidx>",
            "longAsset.txid": "<long_txid>",
            "longAsset.gidx": "<long_gidx>",
            "shortAsset.txid": "<short_txid>",
            "shortAsset.gidx": "<short_gidx>",
            "vaultScript.program": "<vault_program>",
            "vaultScript.version": "01",
            expiry: "<expiry>",
            backupPkA: "<backup_pk_a>",
            backupPkB: "<backup_pk_b>",
            emergencyDelay: "<emergency_delay>",
          },
        },
        spend: { function: "reboard", leaf: "reboard" },
      },
    ],
    outputs: [
      {
        name: "renewed",
        value: { from: "mint" },
        locking: { from: "mint" },
        assets: { from: "mint" },
      },
    ],
    packets: { unmatched: "drop" },
    delegation: {
      schedule: {
        mint: { before_expiry_seconds: Number(renewalWindowSeconds) },
      },
    },
  };
}

export function reboardNclMintDelegation(templateId: string, series: BoundNclSeries): Delegation {
  return {
    templateId,
    variables: {
      control_txid: bytesToHex(series.mintArgs["controlAsset.txid"] as Uint8Array),
      control_gidx: scriptNumHex(series.mintArgs["controlAsset.gidx"] as bigint),
      long_txid: bytesToHex(series.mintArgs["longAsset.txid"] as Uint8Array),
      long_gidx: scriptNumHex(series.mintArgs["longAsset.gidx"] as bigint),
      short_txid: bytesToHex(series.mintArgs["shortAsset.txid"] as Uint8Array),
      short_gidx: scriptNumHex(series.mintArgs["shortAsset.gidx"] as bigint),
      vault_program: bytesToHex(series.mintArgs["vaultScript.program"] as Uint8Array),
      expiry: scriptNumHex(series.mintArgs.expiry as bigint),
      backup_pk_a: compressedEvenKeyHex(series.mintArgs.backupPkA as Uint8Array),
      backup_pk_b: compressedEvenKeyHex(series.mintArgs.backupPkB as Uint8Array),
      emergency_delay: scriptNumHex(series.mintArgs.emergencyDelay as bigint),
    },
  };
}

export function cancelNclOpenIntentTemplate(artifactId: string) {
  return {
    format: "template/v1",
    type: "virtual",
    variables: {
      user_pk: "pubkey",
      user_program: "bytes32",
      mint_program: "bytes32",
      vault_program: "bytes32",
      payout_program: "bytes32",
      long_txid: "bytes32",
      long_gidx: "int",
      short_txid: "bytes32",
      short_gidx: "int",
      collateral: "int",
      payout_amount: "int",
      payout_asset_txid: "bytes32",
      payout_asset_gidx: "int",
      payout_asset_amount: "int",
      deadline: "int",
      exit: "int",
    },
    inputs: [
      {
        name: "intent",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            userPk: "<user_pk>",
            "userScript.program": "<user_program>",
            "userScript.version": "01",
            "mintScript.program": "<mint_program>",
            "mintScript.version": "01",
            "vaultScript.program": "<vault_program>",
            "vaultScript.version": "01",
            "payoutScript.program": "<payout_program>",
            "payoutScript.version": "01",
            "longAsset.txid": "<long_txid>",
            "longAsset.gidx": "<long_gidx>",
            "shortAsset.txid": "<short_txid>",
            "shortAsset.gidx": "<short_gidx>",
            collateral: "<collateral>",
            payoutAmount: "<payout_amount>",
            "payoutAsset.txid": "<payout_asset_txid>",
            "payoutAsset.gidx": "<payout_asset_gidx>",
            payoutAssetAmount: "<payout_asset_amount>",
            deadline: "<deadline>",
            exit: "<exit>",
          },
        },
        spend: { function: "cancelAuto", leaf: "cancelCltv" },
      },
    ],
    outputs: [
      {
        name: "refund",
        index: 0,
        value: { from: "intent" },
        locking: "5120<user_program>",
        assets: { from: "intent" },
      },
    ],
    packets: { output_index: 1 },
  };
}

export function cancelNclOpenIntentDelegation(templateId: string, bound: BoundNclOpenIntent): Delegation {
  return {
    templateId,
    variables: {
      user_pk: compressedEvenKeyHex(bound.args.userPk as Uint8Array),
      user_program: bytesToHex(bound.args["userScript.program"] as Uint8Array),
      mint_program: bytesToHex(bound.args["mintScript.program"] as Uint8Array),
      vault_program: bytesToHex(bound.args["vaultScript.program"] as Uint8Array),
      payout_program: bytesToHex(bound.args["payoutScript.program"] as Uint8Array),
      long_txid: bytesToHex(bound.args["longAsset.txid"] as Uint8Array),
      long_gidx: scriptNumHex(bound.args["longAsset.gidx"] as bigint),
      short_txid: bytesToHex(bound.args["shortAsset.txid"] as Uint8Array),
      short_gidx: scriptNumHex(bound.args["shortAsset.gidx"] as bigint),
      collateral: scriptNumHex(bound.args.collateral as bigint),
      payout_amount: scriptNumHex(bound.args.payoutAmount as bigint),
      payout_asset_txid: bytesToHex(bound.args["payoutAsset.txid"] as Uint8Array),
      payout_asset_gidx: scriptNumHex(bound.args["payoutAsset.gidx"] as bigint),
      payout_asset_amount: scriptNumHex(bound.args.payoutAssetAmount as bigint),
      deadline: scriptNumHex(bound.args.deadline as bigint),
      exit: scriptNumHex(bound.args.exit as bigint),
    },
  };
}

export function cancelNclExitIntentTemplate(artifactId: string) {
  return {
    format: "template/v1",
    type: "virtual",
    variables: {
      user_pk: "pubkey",
      user_program: "bytes32",
      min_btc_out: "int",
      deadline: "int",
      exit: "int",
    },
    inputs: [
      {
        name: "intent",
        contract: {
          definition: { artifact: artifactId },
          arguments: {
            userPk: "<user_pk>",
            "userScript.program": "<user_program>",
            "userScript.version": "01",
            minBtcOut: "<min_btc_out>",
            deadline: "<deadline>",
            exit: "<exit>",
          },
        },
        spend: { function: "cancelAuto", leaf: "cancelCltv" },
      },
    ],
    outputs: [
      {
        name: "refund",
        index: 0,
        value: { from: "intent" },
        locking: "5120<user_program>",
        assets: { from: "intent" },
      },
    ],
    packets: { output_index: 1 },
  };
}

export function cancelNclExitIntentDelegation(templateId: string, bound: BoundNclExitIntent): Delegation {
  return {
    templateId,
    variables: {
      user_pk: compressedEvenKeyHex(bound.args.userPk as Uint8Array),
      user_program: bytesToHex(bound.args["userScript.program"] as Uint8Array),
      min_btc_out: scriptNumHex(bound.args.minBtcOut as bigint),
      deadline: scriptNumHex(bound.args.deadline as bigint),
      exit: scriptNumHex(bound.args.exit as bigint),
    },
  };
}

export type NclReboardLeg = {
  script: InstanceType<typeof arkade.ArkadeProgramScript>;
  coin: {
    txid: string;
    vout: number;
    value: bigint;
    prevTx?: Uint8Array;
    /** Optional assets held by this coin (REQUIRED for `NclMintV1` lanes holding `controlAsset`). */
    assets?: { assetId: string; amount: bigint }[];
  };
};

/**
 * Build a direct BIP-322 v2 `register` intent proof renewing one or more `NclVaultV1` and/or
 * `NclMintV1` coins in an Arkade batch (H3 + M4 keeper primitive, adapted from Arkade-Heroes `buildProof`).
 *
 * Input layout: vin 0 is the BIP-322 `to_spend` dummy input; leg `k` sits at `vin = k + 1` and
 * renews 1-to-1 to `vout = k`, preserving script, value, and (via `asset.Packet`) all held assets.
 */
export function buildNclReboardProof(input: {
  legs: readonly NclReboardLeg[];
  cosignerPubkeyHex: string;
}): {
  proofTx: ReturnType<typeof Intent.create>;
  message: Intent.RegisterMessage;
  emulatorEntries: { vin: number; script: Uint8Array; witness: Uint8Array }[];
} {
  if (input.legs.length === 0) throw new Error("buildNclReboardProof requires at least 1 leg");
  const message: Intent.RegisterMessage = {
    type: "register",
    onchain_output_indexes: [],
    valid_at: 0,
    expire_at: 0,
    cosigners_public_keys: [input.cosignerPubkeyHex],
  };

  const intentInputs = input.legs.map((leg) => {
    const fn = leg.script.functionByName("reboard");
    if (!fn?.arkadeScript) throw new Error(`${leg.script.program.name}.reboard not found`);
    return {
      txid: leg.coin.txid,
      vout: leg.coin.vout,
      value: Number(leg.coin.value),
      forfeitTapLeafScript: fn.tapLeafScript,
      proofTapLeafScript: fn.tapLeafScript,
      tapTree: leg.script.encode(),
      ...(leg.coin.prevTx ? { prevTx: leg.coin.prevTx } : {}),
    };
  });

  const emulatorEntries = input.legs.map((leg, k) => {
    const fn = leg.script.functionByName("reboard")!;
    return { vin: k + 1, script: fn.arkadeScript!, witness: encodeWitness([]) };
  });

  const groups = new Map<string, { ins: [number, bigint][]; outs: [number, bigint][] }>();
  input.legs.forEach((leg, k) => {
    for (const a of leg.coin.assets ?? []) {
      const g = groups.get(a.assetId) ?? { ins: [], outs: [] };
      g.ins.push([k + 1, a.amount]);
      g.outs.push([k, a.amount]);
      groups.set(a.assetId, g);
    }
  });

  const packets: ExtensionPacket[] = [];
  if (groups.size > 0) {
    packets.push(
      Packet.create(
        [...groups.entries()].map(([id, g]) =>
          AssetGroup.create(
            AssetId.fromString(id),
            null,
            g.ins.map(([vin, amt]) => AssetInput.create(vin, amt)),
            g.outs.map(([vout, amt]) => AssetOutput.create(vout, amt)),
            [],
          ),
        ),
      ),
    );
  }
  packets.push(EmulatorPacket.create(emulatorEntries));

  const outputs = [
    ...input.legs.map((leg) => ({ script: leg.script.pkScript, amount: leg.coin.value })),
    Extension.create(packets).txOut(),
  ];

  const proofTx = Intent.create(message, intentInputs as never, outputs);
  return { proofTx, message, emulatorEntries };
}
