import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, resolvePaymentKeyHash, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, TreasuryContract } from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full lock→spend round-trip against a
// real local devnet (Yaci DevKit). It is gated so it runs ONLY when a devnet is
// available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Treasury round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

(canRun ? describe : describe.skip)("Treasury round-trip on a Yaci devnet", () => {
  it("locks 2-of-2, then spends with both co-signers after unlock", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // Two fresh throwaway wallets — the devnet faucet funds them.
    const makeWallet = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      return { wallet, words };
    };
    const one = await makeWallet();
    const two = await makeWallet();
    const address = await one.wallet.getChangeAddress();
    const address2 = await two.wallet.getChangeAddress();

    await provider.addressTopup(address, "10"); // collateral
    await provider.addressTopup(address, "10000"); // funds
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: one.words,
      },
      provider,
    );
    const contract = new TreasuryContract({
      provider,
      network,
      wallet: one.wallet,
    });
    const signers = [
      resolvePaymentKeyHash(address),
      resolvePaymentKeyHash(address2),
    ];

    // Lock 5 ADA in a 2-of-2 treasury, already unlocked.
    const lock = await contract.lock(
      { signers, threshold: 2, unlockTime: Date.now() - 60_000 },
      { lovelace: 5_000_000n },
    );
    await lock.sign();
    await lock.submit();
    await confirmed(provider, lock.txHash);

    const utxo = await contract.getTreasuryUtxo(lock.txHash);
    expect(utxo, "the lock tx should produce a treasury UTxO").toBeDefined();

    // Spend: both co-signers are required signers and both must sign.
    const spendTx = await contract.spend(utxo!, signers);
    await spendTx.sign();
    await spendTx.sign({ signers: [two.wallet] } as never);
    await spendTx.submit();
    await confirmed(provider, spendTx.txHash);
    expect(spendTx.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 180_000);
});
