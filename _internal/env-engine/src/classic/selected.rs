//! Owned Classic fee token shared by fixed and mixed native ledger controllers.
//! Original signed envelopes and the existing closing-ledger seals remain
//! private. A caller cannot supply a charged amount or forge an application grant.
use super::*;

enum Charged {
    Ordinary(TransactionV1Envelope, transaction::FeePhase),
    Wrapper(FeeBumpTransactionEnvelope, fee_bump::FeePhase),
}
pub(crate) struct Fee(Charged);

impl Fee {
    pub(crate) fn prepare(
        world: &mut World,
        envelope: &TransactionEnvelope,
        component_base_fee: i64,
    ) -> R<Self> {
        Ok(Self(match envelope {
            TransactionEnvelope::Tx(inner) => Charged::Ordinary(
                inner.clone(),
                transaction::prepare_fee_v1(world, inner, component_base_fee)?,
            ),
            TransactionEnvelope::TxFeeBump(wrapper) => Charged::Wrapper(
                wrapper.clone(),
                fee_bump::prepare_fee(world, wrapper, component_base_fee)?,
            ),
            TransactionEnvelope::TxV0(_) => {
                return Err("selected Classic fee requires canonical ingress".into());
            }
        }))
    }
    pub(crate) fn charged(&self) -> i64 {
        match &self.0 {
            Charged::Ordinary(_, fee) => fee.charged_fee(),
            Charged::Wrapper(_, fee) => fee.charged_fee(),
        }
    }
    pub(crate) fn changes(&self) -> &LedgerEntryChanges {
        match &self.0 {
            Charged::Ordinary(_, fee) => fee.fee_changes(),
            Charged::Wrapper(_, fee) => fee.fee_changes(),
        }
    }
    pub(crate) fn apply(
        self,
        world: &mut World,
        local_time: Option<u64>,
        emit_events: bool,
        maximum_sequences: &BTreeMap<AccountId, i64>,
    ) -> R<transaction::Outcome> {
        match self.0 {
            Charged::Ordinary(inner, fee) => transaction::apply_charged_with_set(
                world,
                inner,
                fee,
                local_time,
                emit_events,
                maximum_sequences,
            ),
            Charged::Wrapper(wrapper, fee) => fee_bump::apply_charged(
                world,
                wrapper,
                fee,
                local_time,
                emit_events,
                maximum_sequences,
            ),
        }
    }
}
