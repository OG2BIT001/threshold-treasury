import {
  applyCborEncoding,
  BuiltTx,
  deserializeDatum,
  guard,
  IFetcher,
  ISubmitter,
  mConStr0,
  NetworkInput,
  output,
  resolveScriptHash,
  spend,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Threshold Treasury contract.
// No Node-only dependencies, so this is safe in a browser frontend as well
// as a backend. The on-chain blueprint is bundled at build time from
// ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs).

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Shape of the CIP-57 blueprint fields this library reads. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "treasury.treasury.spend". Match on the "<validator>.<purpose>" suffix.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Compiled treasury spend validator from the bundled blueprint. */
export function getBundledTreasuryValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain " +
        "component (its `just build` writes ../blueprint/plutus.json), " +
        "then rebuild the off-chain component.",
    );
  }
  return findValidator(bundledBlueprint, "treasury.spend");
}

/**
 * Treasury configuration, mirroring the on-chain `TreasuryDatum`:
 * m-of-n co-signers plus a timelock.
 */
export type TreasuryDatum = {
  /** The n co-signer verification key hashes (28-byte hex). */
  signers: string[];
  /** Minimum m of `signers` that must sign a spend. */
  threshold: number;
  /** Earliest spend time, POSIX milliseconds. */
  unlockTime: number;
};

/** Validate a datum config the same way the validator will judge it. */
export function validateTreasuryDatum(datum: TreasuryDatum): void {
  const unique = new Set(datum.signers.map((s) => s.toLowerCase()));
  for (const signer of datum.signers) {
    if (!/^[0-9a-fA-F]{56}$/.test(signer)) {
      throw new Error(`Signer key hash must be 28 bytes hex: ${signer}`);
    }
  }
  if (unique.size !== datum.signers.length) {
    throw new Error("Signers must be distinct (duplicates do not double-count)");
  }
  if (
    !Number.isInteger(datum.threshold) ||
    datum.threshold < 1 ||
    datum.threshold > datum.signers.length
  ) {
    throw new Error(
      `Threshold must satisfy 1 <= threshold <= ${datum.signers.length}`,
    );
  }
  if (!Number.isSafeInteger(datum.unlockTime) || datum.unlockTime < 0) {
    throw new Error("unlockTime must be a non-negative POSIX ms integer");
  }
}

/** Encode a datum as Plutus data: Constr 0 [signers, threshold, unlock]. */
export function encodeTreasuryDatum(datum: TreasuryDatum) {
  validateTreasuryDatum(datum);
  return mConStr0([
    datum.signers.map((s) => s.toLowerCase()),
    datum.threshold,
    datum.unlockTime,
  ]);
}

/** Decode the inline datum of a treasury UTxO back to its config. */
export function decodeTreasuryDatum(plutusDataHex: string): TreasuryDatum {
  const data = deserializeDatum(plutusDataHex) as unknown as {
    constructor: bigint;
    fields: [
      { list: { bytes: string }[] },
      { int: bigint },
      { int: bigint },
    ];
  };
  if (data.constructor !== 0n || data.fields.length !== 3) {
    throw new Error("UTxO datum is not a TreasuryDatum");
  }
  const datum: TreasuryDatum = {
    signers: data.fields[0].list.map((s) => s.bytes),
    threshold: Number(data.fields[1].int),
    unlockTime: Number(data.fields[2].int),
  };
  validateTreasuryDatum(datum);
  return datum;
}

/** Every Mesh provider (BlockfrostProvider, YaciProvider, ...) is both. */
export type TreasuryProvider = IFetcher & ISubmitter;

/** Lovelace and assets by unit; amounts are bigint. */
export type TreasuryValue = { lovelace?: bigint } & Record<string, bigint>;

export type TreasuryContractInput = {
  provider: TreasuryProvider;
  /** "preview" | "preprod" | "mainnet" | customNetwork(...) for a devnet. */
  network: NetworkInput;
  /** Wallet that pays fees/change and signs (MeshWallet or CIP-30 API). */
  wallet: TxWallet;
};

export class TreasuryContract {
  private readonly provider: TreasuryProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly script: string;

  constructor(input: TreasuryContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
    });
    // The validator takes no parameters; CBOR-encode the compiled code.
    this.script = applyCborEncoding(getBundledTreasuryValidator());
  }

  /** Script hash of the treasury validator (its payment credential). */
  get scriptHash(): string {
    return resolveScriptHash(this.script, LANGUAGE_VERSION);
  }

  /** Address funds are locked at, for the builder's network. */
  get address(): string {
    return this.builder.scriptAddress({
      code: this.script,
      version: LANGUAGE_VERSION,
    });
  }

  /**
   * Build a transaction locking `value` in the treasury under `datum`.
   * Returns the built, UNSIGNED transaction.
   */
  lock = async (
    datum: TreasuryDatum,
    value: TreasuryValue,
  ): Promise<BuiltTx> => {
    return this.builder.build(
      [
        output({
          address: this.address,
          value,
          datum: { type: "inline", data: encodeTreasuryDatum(datum) },
          label: "treasury",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction spending a treasury UTxO. `signingKeyHashes` are
   * the co-signers who will actually sign (at least `datum.threshold` of
   * the datum signers); each becomes a required signer, which is what the
   * validator counts in `extra_signatories`. Validity starts at the
   * datum's unlock time, satisfying the timelock. Released funds go to
   * `recipient` if given, else back to the payer as change. Every listed
   * co-signer must sign before submission — coordinate off-chain.
   */
  spend = async (
    utxo: UTxO,
    signingKeyHashes: string[],
    recipient?: string,
  ): Promise<BuiltTx> => {
    if (utxo.output.plutusData === undefined) {
      throw new Error("Treasury UTxO has no inline datum");
    }
    const datum = decodeTreasuryDatum(utxo.output.plutusData);
    const signers = [...new Set(signingKeyHashes.map((s) => s.toLowerCase()))];
    const members = new Set(datum.signers);
    const memberSigners = signers.filter((s) => members.has(s));
    if (memberSigners.length < datum.threshold) {
      throw new Error(
        `Need at least ${datum.threshold} datum signers to sign; ` +
          `got ${memberSigners.length} (${signers.length} listed)`,
      );
    }

    const parts = [
      spend.plutus({
        utxo,
        script: { code: this.script, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr0([]) },
        label: "treasury",
      }),
      // Required signers -> extra_signatories on-chain.
      ...signers.map((keyHash) => guard.pubKey({ keyHash })),
      // Validity lower bound at/after unlock_time -> timelock check.
      validity({ from: datum.unlockTime }),
    ];
    if (recipient !== undefined) {
      const lovelace = BigInt(
        utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
      );
      parts.push(
        output({
          address: recipient,
          value: { lovelace },
          label: "payout",
        }) as never,
      );
    }
    return this.builder.build(parts as never, { payer: this.wallet });
  };

  /** Find the treasury UTxO produced by a lock transaction. */
  getTreasuryUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) => u.output.address === this.address && u.output.plutusData,
    );
  };
}
