import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeTreasuryDatum,
  encodeTreasuryDatum,
  getBundledTreasuryValidator,
  hasBundledBlueprint,
  TreasuryContract,
  validateTreasuryDatum,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so validator tests run once the on-chain
// component has been built. No wallet or network needed.

const A = "aa".repeat(28);
const B = "bb".repeat(28);
const C = "cc".repeat(28);
const DATUM = { signers: [A, B, C], threshold: 2, unlockTime: 1_800_000_000_000 };

describe("Treasury datum", () => {
  it("round-trips through Plutus data encoding", () => {
    const cbor = serializeData(encodeTreasuryDatum(DATUM));
    expect(decodeTreasuryDatum(cbor)).toEqual(DATUM);
  });

  it("rejects duplicate signers", () => {
    expect(() =>
      validateTreasuryDatum({ signers: [A, A], threshold: 1, unlockTime: 0 }),
    ).toThrow(/distinct/);
  });

  it("rejects thresholds outside 1..n", () => {
    expect(() => validateTreasuryDatum({ ...DATUM, threshold: 0 })).toThrow();
    expect(() => validateTreasuryDatum({ ...DATUM, threshold: 4 })).toThrow();
  });

  it("rejects malformed signer hashes", () => {
    expect(() =>
      validateTreasuryDatum({ signers: ["abcd"], threshold: 1, unlockTime: 0 }),
    ).toThrow(/28 bytes/);
  });
});

describe("Treasury off-chain", () => {
  it.runIf(hasBundledBlueprint())(
    "bundles the treasury validator from the blueprint",
    () => {
      expect(getBundledTreasuryValidator().length).toBeGreaterThan(0);
    },
  );

  it.runIf(hasBundledBlueprint())(
    "derives the script hash and preprod address",
    () => {
      const contract = new TreasuryContract({
        provider: undefined as never,
        wallet: undefined as never,
        network: "preprod",
      });
      expect(contract.scriptHash).toMatch(/^[0-9a-f]{56}$/);
      expect(contract.address.startsWith("addr_test")).toBe(true);
    },
  );
});
