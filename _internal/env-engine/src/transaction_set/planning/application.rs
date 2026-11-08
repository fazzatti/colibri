//! Private phase transition: every fee is reserved before any Classic body.
//! Typed private stages retain all fees, preapplications, bodies and refunds.
use super::*;

pub(crate) struct ClassicApplied {
    pub(super) plan: Plan,
    pub(super) world: World,
    pub(super) outcomes: Vec<(usize, classic::SelectedOutcome)>,
    pub(super) soroban_charges: Vec<fees::Charge>,
}

/// All selected Soroban sequence/signature phases are complete. No Soroban
/// footprint body or refund has run, and this staged world is still private.
pub(crate) struct SorobanPrepared {
    pub(super) plan: Plan,
    pub(super) world: World,
    pub(super) classic_outcomes: Vec<(usize, classic::SelectedOutcome)>,
    pub(super) soroban: Vec<(fees::Charge, classic::SorobanPreapply)>,
}

/// Every body has finished; refunds are still withheld. Consuming this stage
/// settles against final account state without publishing an incomplete close.
pub(crate) struct BodiesApplied {
    pub(super) plan: Plan,
    pub(super) world: World,
    pub(super) classic_outcomes: Vec<(usize, classic::SelectedOutcome)>,
    pending: Vec<(fees::Charge, transactions::SelectedPending)>,
}

pub(crate) struct Settled {
    pub(super) plan: Plan,
    pub(super) world: World,
    pub(super) classic_outcomes: Vec<(usize, classic::SelectedOutcome)>,
    pub(super) soroban: Vec<(fees::Charge, transactions::SelectedOutcome)>,
    /// Net fee-pool change for this set. The caller supplies the actual opening
    /// header pool; this does not fabricate a canonical header from zero.
    pub(super) fee_pool_delta: i64,
}

/// Core SHA.cpp subSha256: uint64 XDR is big-endian, and the index includes
/// preceding Classic transactions, not only the Soroban phase.
fn transaction_seed(hash: [u8; 32], index: u64) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(hash);
    digest.update(index.to_be_bytes());
    digest.finalize().into()
}

impl SorobanPrepared {
    pub(crate) fn execute_bodies(
        self,
        metadata: transactions::SelectedMetadata,
    ) -> R<BodiesApplied> {
        let Self {
            plan,
            mut world,
            classic_outcomes,
            soroban,
        } = self;
        let mut pending = Vec::with_capacity(soroban.len());
        for (offset, (charge, prepared)) in soroban.into_iter().enumerate() {
            let index = u64::try_from(plan.classic_indices.len())
                .map_err(|_| "selected transaction index overflow")?
                .checked_add(
                    u64::try_from(offset).map_err(|_| "selected transaction index overflow")?,
                )
                .ok_or("selected transaction index overflow")?;
            let seed = transaction_seed(plan.selected.hash, index);
            let (next, result) =
                transactions::execute_selected(&world, prepared, charge.charged, seed, metadata)?;
            world = next;
            pending.push((charge, result));
        }
        Ok(BodiesApplied {
            plan,
            world,
            classic_outcomes,
            pending,
        })
    }
}

impl BodiesApplied {
    pub(crate) fn settle(self) -> R<Settled> {
        let Self {
            plan,
            mut world,
            classic_outcomes,
            pending,
        } = self;
        let mut soroban = Vec::with_capacity(pending.len());
        for (charge, pending) in pending {
            let reply = pending.settle(&mut world)?;
            soroban.push((charge, reply));
        }
        let fee_pool_delta = net_fees(
            classic_outcomes
                .iter()
                .map(|(_, outcome)| outcome.result.fee_charged)
                .chain(
                    soroban
                        .iter()
                        .map(|(_, outcome)| outcome.result.fee_charged),
                ),
        )?;
        Ok(Settled {
            fee_pool_delta,
            plan,
            world,
            classic_outcomes,
            soroban,
        })
    }
}

fn net_fees(fees: impl IntoIterator<Item = i64>) -> R<i64> {
    fees.into_iter().try_fold(0i64, add_settled_fee)
}

// One arithmetic boundary for every iterator shape, including an empty set.
// Invalid amounts never become zero or a saturating/wrapped fee-pool value.
fn add_settled_fee(sum: i64, fee: i64) -> R<i64> {
    if fee < 0 {
        return Err("negative settled fee".into());
    }
    sum.checked_add(fee)
        .ok_or_else(|| "settled fee-pool overflow".into())
}

impl Settled {
    pub(crate) fn fee_pool_after(&self, opening: i64) -> R<i64> {
        net_fees([opening, self.fee_pool_delta])
    }
}

impl ClassicApplied {
    pub(crate) fn prepare_soroban(self) -> R<SorobanPrepared> {
        let Self {
            plan,
            mut world,
            outcomes,
            soroban_charges,
        } = self;
        let mut soroban = Vec::with_capacity(soroban_charges.len());
        // Core preParallelApplyAndCollectModifiedClassicEntries first visits
        // every selected transaction. Loading/executing footprints comes later.
        for charge in soroban_charges {
            let prepared = classic::preapply_soroban(
                &mut world,
                &plan.envelopes[charge.input_index],
                plan.local_time,
            )?;
            soroban.push((charge, prepared));
        }
        Ok(SorobanPrepared {
            plan,
            world,
            classic_outcomes: outcomes,
            soroban,
        })
    }
}

impl fees::Reservation {
    pub(crate) fn apply_classic(self, emit_events: bool) -> R<ClassicApplied> {
        let Self {
            plan,
            mut world,
            charges,
        } = self;
        let mut outcomes = Vec::with_capacity(plan.classic_indices.len());
        let mut soroban_charges = Vec::with_capacity(plan.soroban_indices.len());
        for mut charge in charges {
            if let Some(phase) = charge.classic.take() {
                let outcome = phase.apply(
                    &mut world,
                    plan.local_time,
                    emit_events,
                    &plan.selected.maximum_sequences,
                )?;
                outcomes.push((charge.input_index, outcome));
            } else {
                soroban_charges.push(charge);
            }
        }
        Ok(ClassicApplied {
            plan,
            world,
            outcomes,
            soroban_charges,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fee_pool_rejects_negative_amounts_and_overflow_without_saturation() {
        assert_eq!(net_fees([]).unwrap(), 0);
        assert_eq!(net_fees([7, 100, 200]).unwrap(), 307);
        assert_eq!(net_fees([i64::MAX, 0]).unwrap(), i64::MAX);
        assert!(net_fees([-1]).unwrap_err().contains("negative"));
        assert!(net_fees([i64::MAX, 1]).unwrap_err().contains("overflow"));
    }

    #[test]
    fn canonical_seed_uses_xdr_u64_and_global_transaction_index() {
        // Independently computed SHA-256 vectors for Core subSha256's exact
        // seed || XDR(uint64) preimage; Classic count contributes to the index.
        assert_eq!(
            transaction_seed([9; 32], 0),
            [
                221, 177, 75, 49, 231, 98, 190, 185, 137, 10, 82, 69, 5, 61, 197, 68, 68, 163, 6,
                101, 164, 113, 151, 228, 228, 144, 5, 233, 167, 242, 148, 113
            ]
        );
        assert_eq!(
            transaction_seed([9; 32], 2),
            [
                217, 174, 147, 59, 162, 166, 164, 113, 120, 87, 215, 180, 39, 163, 51, 11, 215, 72,
                1, 56, 138, 94, 183, 253, 86, 88, 56, 127, 145, 91, 3, 255
            ]
        );
    }
}
