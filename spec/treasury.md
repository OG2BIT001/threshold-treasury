# Threshold Treasury — protocol specification

An m-of-n multisig treasury vault with a timelock, for teams, DAOs and
SMEs that hold ADA/stablecoins and cannot afford single-key risk.

## Actors

- **Co-signers** (n of them): holders of the verification keys named in the
  datum. Any m of them together can spend; fewer cannot.
- **Funder**: anyone who locks funds into the treasury (locking is a plain
  payment to the script address with an inline datum — no validator runs).
- **Payer**: whoever builds/pays fees for the spend transaction. The payer
  need not be a co-signer.

## Validator

One Plutus V3 spending validator, `treasury` (`on-chain/validators/treasury.ak`),
no parameters, no minting policy.

- **Datum** `TreasuryDatum { signers, threshold, unlock_time }` (inline):
  the n co-signer key hashes, the minimum m, and the earliest spend time
  in POSIX milliseconds.
- **Redeemer** `Spend` (the only action).

A spend is valid iff **both** hold:

1. **Threshold:** at least `threshold` distinct datum signers appear in the
   transaction's `extra_signatories` (i.e. are required signers who
   actually signed). Checked with ContractsLibrary's
   `contracts_library/smart_wallet/checks.members_signed`
   (input-output-hk/contracts-library-aiken v0.2.0): members are a set,
   duplicate members/signatures count once, non-member signatures are
   ignored, and `0 < threshold <= distinct members` is enforced.
2. **Timelock:** the transaction validity range has a finite lower bound
   `>= unlock_time`. An open-ended lower bound never satisfies the
   timelock, because such a transaction could be valid before unlock.

## Transactions

- **Lock:** pay value to the script address with an inline `TreasuryDatum`.
  Off-chain code validates the config first (distinct 28-byte signer
  hashes, `1 <= threshold <= n`) so funds are not locked under a datum
  the validator can never accept.
- **Spend:** consume the treasury UTxO with redeemer `Spend`, list the
  signing co-signers as required signers (MeshJS `guard.pubKey`), set
  validity `from = unlock_time`, pay out to the recipient/change. Each
  listed co-signer adds their signature before submission; coordination
  (who approves what) happens off-chain.

## Invariants

- No spend with fewer than m distinct member signatures — including via
  duplicate signers in the datum or duplicate signatures in the tx.
- No spend whose validity could start before `unlock_time`.
- A datum with `threshold = 0` or `threshold > n` can never be spent
  (funds locked under it are stuck — the off-chain validator prevents
  creating one).
- The validator does not restrict where released funds go: m co-signers
  agreeing is the authorisation, exactly like a multisig wallet.

## Deliberate non-goals (this version)

No propose/approve on-chain state machine, no per-period spending limits,
no recipient allow-list, no member rotation. ContractsLibrary's smart
wallet offers delegated withdraw-0 scripts for such rules; composing one
(e.g. a spending-limit script) is the roadmap item, not a silent omission.

## Tests

`aiken check` — 11 tests: threshold met passes, all-signers passes,
below-threshold fails, duplicate signature fails, duplicate datum member
fails, wrong signer fails, timelock not reached fails, open-ended validity
fails, zero threshold fails, threshold above n fails, missing datum fails.
Off-chain unit tests cover datum encode/decode and config validation; the
Yaci devnet integration test locks 2-of-2 and spends with both co-signers.
