use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval}
use cardano/transaction.{OutputReference, Transaction, placeholder}
use contracts_library/smart_wallet/checks.{members_signed}
use helpers.{mock_output_reference}

// Threshold Treasury — an m-of-n multisig vault with a timelock.
//
// Funds are locked at this script address with an inline `TreasuryDatum`
// naming the co-signer key hashes, the approval threshold, and the earliest
// time (POSIX milliseconds) the vault may be spent. Spending requires BOTH:
//
//   1. at least `threshold` distinct datum signers present in the
//      transaction's `extra_signatories` — checked with ContractsLibrary's
//      `members_signed` predicate (input-output-hk/contracts-library-aiken,
//      smart_wallet/checks), which treats members as a set, ignores
//      non-member signatures, and rejects thresholds outside
//      `0 < threshold <= distinct members`; and
//   2. a transaction validity range whose lower bound is at or after
//      `unlock_time`, so the ledger itself proves the timelock has passed.
//
// There is deliberately no propose/approve state machine and no spending
// limit engine in this version: co-signers coordinate off-chain and each
// adds their signature to the spend transaction (required signers), which
// is exactly what `extra_signatories` records on-chain.

/// Datum carried by every treasury UTxO.
pub type TreasuryDatum {
  /// The n co-signer verification key hashes.
  signers: List<VerificationKeyHash>,
  /// Minimum m of `signers` that must sign a spend.
  threshold: Int,
  /// Earliest spend time, POSIX milliseconds. The spend transaction's
  /// validity lower bound must be >= this value.
  unlock_time: Int,
}

/// The only action on a treasury UTxO: spend it (subject to the checks).
pub type TreasuryRedeemer {
  Spend
}

/// Has the timelock passed? True only when the validity range has a finite
/// lower bound at or after `unlock_time`. An open-ended lower bound
/// (NegativeInfinity) never satisfies a timelock, because such a transaction
/// could be valid before the unlock time.
pub fn timelock_passed(validity_range: Interval, unlock_time: Int) -> Bool {
  when validity_range.lower_bound.bound_type is {
    Finite(lower) -> lower >= unlock_time
    _ -> False
  }
}

validator treasury {
  spend(
    datum: Option<TreasuryDatum>,
    _redeemer: TreasuryRedeemer,
    _input: OutputReference,
    tx: Transaction,
  ) {
    expect Some(TreasuryDatum { signers, threshold, unlock_time }) = datum
    let threshold_met = members_signed(signers, threshold, tx.extra_signatories)
    let unlocked = timelock_passed(tx.validity_range, unlock_time)
    threshold_met && unlocked
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const signer_a: VerificationKeyHash =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const signer_b: VerificationKeyHash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const signer_c: VerificationKeyHash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const outsider: VerificationKeyHash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const unlock: Int = 1_800_000_000_000

fn datum_2_of_3() -> TreasuryDatum {
  TreasuryDatum {
    signers: [signer_a, signer_b, signer_c],
    threshold: 2,
    unlock_time: unlock,
  }
}

fn spend_tx(
  signatories: List<VerificationKeyHash>,
  validity_range: Interval,
) -> Transaction {
  Transaction { ..placeholder, extra_signatories: signatories, validity_range }
}

test threshold_met_after_unlock_passes() {
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_c], interval.after(unlock)),
  )
}

test all_signers_after_unlock_passes() {
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx(
      [signer_a, signer_b, signer_c],
      interval.between(unlock + 60_000, unlock + 600_000),
    ),
  )
}

test below_threshold_fails() fail {
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a], interval.after(unlock)),
  )
}

test duplicate_signer_does_not_double_count() fail {
  // The same member listed twice in extra_signatories is still one approval.
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_a], interval.after(unlock)),
  )
}

test duplicate_member_in_datum_does_not_double_count() fail {
  // A datum that lists signer_a twice must not let one signature meet a
  // threshold of 2 (members are treated as a set).
  let datum = TreasuryDatum {
    signers: [signer_a, signer_a, signer_b],
    threshold: 2,
    unlock_time: unlock,
  }
  treasury.spend(
    Some(datum),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a], interval.after(unlock)),
  )
}

test wrong_signers_fail() fail {
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, outsider], interval.after(unlock)),
  )
}

test timelock_not_reached_fails() fail {
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_b], interval.after(unlock - 1)),
  )
}

test open_ended_validity_fails_timelock() fail {
  // No finite lower bound: the tx could be valid before unlock, so reject
  // even with the threshold met.
  treasury.spend(
    Some(datum_2_of_3()),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_b], interval.before(unlock + 600_000)),
  )
}

test zero_threshold_fails() fail {
  let datum = TreasuryDatum {
    signers: [signer_a, signer_b],
    threshold: 0,
    unlock_time: unlock,
  }
  treasury.spend(
    Some(datum),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_b], interval.after(unlock)),
  )
}

test threshold_above_member_count_fails() fail {
  let datum = TreasuryDatum {
    signers: [signer_a, signer_b],
    threshold: 3,
    unlock_time: unlock,
  }
  treasury.spend(
    Some(datum),
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_b], interval.after(unlock)),
  )
}

test missing_datum_fails() fail {
  treasury.spend(
    None,
    Spend,
    mock_output_reference(0),
    spend_tx([signer_a, signer_b], interval.after(unlock)),
  )
}
