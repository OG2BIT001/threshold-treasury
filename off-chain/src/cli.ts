import { resolvePaymentKeyHash } from "@meshsdk/core";

import {
  getBundledTreasuryValidator,
  hasBundledBlueprint,
} from "./contract.js";
import {
  createTreasuryContractFromEnv,
  loadEnv,
  topupOnDevnet,
} from "./node.js";

// Runnable entry point. Submits real transactions when the blueprint is
// bundled and the required environment variables are present (see
// .env.example); degrades to guidance otherwise.
//
//   npm start                                   # status
//   npx tsx src/cli.ts address                  # script hash + address
//   npx tsx src/cli.ts lock <lovelace> <threshold> <unlockUnixMs> <signerKeyHash...>
//   npx tsx src/cli.ts spend <lockTxHash> <signerKeyHash...>
//
// `spend` lists every co-signer who will sign; this CLI signs with the
// configured wallet only, so submission succeeds directly when that wallet
// alone meets the threshold (e.g. 1-of-n). For m > 1, co-signers add their
// signatures to the built transaction before submission.

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }
  console.log(
    `Bundled treasury validator: ${getBundledTreasuryValidator().length} hex chars`,
  );
  const env = loadEnv();
  if (env.ok) {
    console.log(`Environment ready (network: ${env.env.network}).`);
    console.log("  npx tsx src/cli.ts address");
    console.log(
      "  npx tsx src/cli.ts lock <lovelace> <threshold> <unlockUnixMs> <signerKeyHash...>",
    );
    console.log("  npx tsx src/cli.ts spend <lockTxHash> <signerKeyHash...>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function address(): Promise<void> {
  const env = requireEnv();
  const { contract, wallet } = await createTreasuryContractFromEnv({ env });
  console.log(`Network:       ${env.network}`);
  console.log(`Script hash:   ${contract.scriptHash}`);
  console.log(`Treasury addr: ${contract.address}`);
  const walletAddress = await wallet.getChangeAddress();
  console.log(`Wallet addr:   ${walletAddress}`);
  console.log(
    `Wallet key hash (use as a signer): ${resolvePaymentKeyHash(walletAddress)}`,
  );
}

async function lock(args: string[]): Promise<void> {
  const [lovelace, threshold, unlockUnixMs, ...signers] = args;
  if (!lovelace || !threshold || !unlockUnixMs || signers.length === 0) {
    throw new Error(
      "usage: lock <lovelace> <threshold> <unlockUnixMs> <signerKeyHash...>",
    );
  }
  const env = requireEnv();
  const { contract, wallet, provider } =
    await createTreasuryContractFromEnv({ env });
  const walletAddress = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, walletAddress, "10000")) {
    console.log("Funded wallet from the devnet faucet.");
  }
  const built = await contract.lock(
    {
      signers,
      threshold: Number(threshold),
      unlockTime: Number(unlockUnixMs),
    },
    { lovelace: BigInt(lovelace) },
  );
  await built.sign();
  await built.submit();
  console.log(`Locked ${lovelace} lovelace in the treasury.`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  treasury address: ${contract.address}`);
  console.log("Spend it (after unlock, with threshold signers) with:");
  console.log(`  npx tsx src/cli.ts spend ${built.txHash} ${signers.join(" ")}`);
}

async function spend(args: string[]): Promise<void> {
  const [lockTxHash, ...signers] = args;
  if (!lockTxHash || signers.length === 0) {
    throw new Error("usage: spend <lockTxHash> <signerKeyHash...>");
  }
  const env = requireEnv();
  const { contract } = await createTreasuryContractFromEnv({ env });
  const utxo = await contract.getTreasuryUtxo(lockTxHash);
  if (utxo === undefined) {
    throw new Error(`No treasury UTxO found in tx ${lockTxHash}.`);
  }
  const built = await contract.spend(utxo, signers);
  await built.sign();
  await built.submit();
  console.log("Treasury spent; funds released to the wallet.");
  console.log(`  tx: ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "address":
      await address();
      break;
    case "lock":
      await lock(args);
      break;
    case "spend":
      await spend(args);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | address | lock | spend`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
