# Threshold Treasury

**Team:** OG2BIT (solo) — Cardano DevX Hackathon entry.

**What:** An m-of-n multisig treasury vault on Cardano. Funds are locked
under a datum naming the co-signer key hashes, an approval threshold, and
a timelock. Spending requires at least *m* distinct co-signers to sign the
transaction **and** the transaction's validity to start at or after the
unlock time. Built with [cardano-init](https://github.com/input-output-hk/cardano-init)
(Aiken on-chain, MeshJS off-chain, Yaci DevKit devnet) and
[ContractsLibrary](https://github.com/input-output-hk/contracts-library-aiken)
building blocks. Target network: **preprod**.

Think of it as a shared safe for a DAO, a startup, or a family business
holding ADA/stablecoins: no single lost or stolen key can move the money,
and the timelock stops rushed or coerced withdrawals.

## Deployed identifiers (preprod)

| Item | Value |
|---|---|
| Validator script hash | `ac1ca090ba69456b27500fc7dda45a3d4f2e7e85e5fd32e4b4539546` |
| Treasury address (preprod/preview) | `addr_test1wzkpegyshf5526e82q8u0hdytg757tn7shjl6vhyk3fe23s7p2038` |
| Policy ID | _none — this is a spending validator only; no tokens are minted_ |
| Preprod deployment status | **Live on preprod (2026-12-11).** Lock tx [`9d52afc1…cabf77`](https://preprod.cardanoscan.io/transaction/9d52afc1f771c43644b1b27a704150fe35a7cff4aa97080a624ee5e95bcabf77) locked 2 tADA in the treasury (1-of-1 datum, 2-minute timelock); spend tx [`4e725e0c…89154`](https://preprod.cardanoscan.io/transaction/4e725e0c7e0105c1e337a6e44adcc0a004f1cc6e3103a4c4a7d121b41b489154) released it after the timelock with the threshold signature — full lock→spend round-trip verified on-chain via Koios. A 2-of-2 lock→spend Yaci devnet integration test is also included (`just test-integration`); it could not run in the build VM (Yaci DevKit's port-availability check fails there despite the ports being free), so treat the devnet round-trip as written-but-unverified until run on a normal dev machine. |

## How it works

- **Datum** (inline, on every treasury UTxO):
  `TreasuryDatum { signers, threshold, unlock_time }`.
- **Redeemer:** `Spend`.
- **Threshold check:** ContractsLibrary's
  `contracts_library/smart_wallet/checks.members_signed`
  (contracts-library-aiken v0.2.0) — at least `threshold` distinct datum
  signers must be in the transaction's `extra_signatories`. Duplicates
  count once, non-members are ignored, invalid thresholds are rejected.
- **Timelock check:** the validity range must have a finite lower bound
  `>= unlock_time` (POSIX ms). Open-ended validity is rejected.
- **Off-chain (MeshJS):** `lock` pays into the script address with the
  inline datum; `spend` consumes the UTxO with each signing co-signer as a
  required signer (`guard.pubKey`) and validity from the unlock time.
  Co-signers coordinate off-chain and each adds their signature.

Full specification: [`spec/treasury.md`](spec/treasury.md).

Deliberately out of scope for this version: on-chain propose/approve
state machine, per-period spending limits, recipient allow-lists, member
rotation. ContractsLibrary's smart-wallet delegated withdraw-0 scripts
are the intended composition path for those rules (roadmap).

## Architecture

```
threshold-treasury/
├── Justfile          # Task orchestration (build/test/clean)
├── on-chain/         # Aiken validator + tests -> blueprint/plutus.json
├── off-chain/        # MeshJS library + CLI (lock/spend/address)
├── devnet/           # Yaci DevKit local devnet + integration test
├── blueprint/        # CIP-57 Plutus blueprint (build artifact)
├── spec/             # Protocol specification
└── PITCH.pdf         # Hackathon pitch
```

## Build & test

Prerequisites: [`just`](https://just.systems), Aiken v1.1.24
(`npm install -g @aiken-lang/aiken` or [aikup](https://aiken-lang.org/installation-instructions)),
Node 18+. Yaci DevKit (`npm install -g @bloxbean/yaci-devkit`) only for
the devnet integration test; without it that test skips gracefully.

```bash
just build-on-chain    # aiken build -> blueprint/plutus.json
just test-on-chain     # aiken check (11 validator tests)
just build-off-chain   # bundle blueprint + tsc
just test-off-chain    # vitest unit tests
just test-integration  # ephemeral Yaci devnet: 2-of-2 lock -> spend (see status note above)
just build             # everything
just test              # everything, in order
```

## Run against preprod (one command per action)

1. Get a free [Demeter](https://demeter.run) preprod API key and a
   throwaway preprod wallet mnemonic funded from the
   [Cardano testnet faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).
2. `cp off-chain/.env.example off-chain/.env.local` and fill in
   `DEMETER_API_KEY` and `MNEMONIC` (gitignored; never commit secrets).
   `CARDANO_NETWORK=preprod` is already set in the root `.env`.
3. Then:

```bash
cd off-chain
npm start                                   # status / readiness
npx tsx src/cli.ts address                  # script hash, treasury + wallet signer hash
# Lock 5 ADA in a 2-of-3 treasury unlocking at a unix-ms time:
npx tsx src/cli.ts lock 5000000 2 1798761600000 <signerHashA> <signerHashB> <signerHashC>
# After unlock, spend (list every co-signer who will sign):
npx tsx src/cli.ts spend <lockTxHash> <signerHashA> <signerHashB>
```

The CLI signs with the configured wallet; for m > 1 the other co-signers
add their signatures to the built transaction before submission (the
library's `TreasuryContract.spend` returns the unsigned `BuiltTx` for
exactly this, and is importable from a browser frontend with a CIP-30
wallet). There is no hosted web UI in this submission — the CLI/library
is the interface.

Local devnet instead of preprod: `just -f devnet/Justfile dev` writes
`INDEXER_URL` into `.env`, and the same commands run against the devnet
with automatic faucet top-up.

## Security tests

`aiken check` covers: threshold met, all signers, below threshold,
duplicate signature, duplicate datum member, wrong signer, timelock not
reached, open-ended validity, zero threshold, threshold above n, missing
datum. Off-chain tests cover datum round-trip and config validation
(so an unspendable datum is never locked). See `spec/treasury.md`.

## Tooling credits

Generated with cardano-init; on-chain logic in Aiken (stdlib v4.0.0) using
ContractsLibrary (input-output-hk/contracts-library-aiken v0.2.0,
Apache-2.0, pre-release/unaudited — noted honestly); off-chain MeshJS
(@meshsdk/core 2.0.1); devnet Yaci DevKit. All other code is original to
this hackathon entry.
