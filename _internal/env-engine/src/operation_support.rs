//! The agreed operation capability boundary, tied exhaustively to XDR28.
//! An excluded operation is a tool limitation, not a Stellar result code.
use super::*;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Support {
    Classic,
    Soroban,
    Excluded,
}

/// No wildcard: a new upstream discriminant requires an explicit scope review.
pub(super) fn support(kind: OperationType) -> Support {
    match kind {
        OperationType::CreateAccount
        | OperationType::ChangeTrust
        | OperationType::SetOptions
        | OperationType::SetTrustLineFlags
        | OperationType::BeginSponsoringFutureReserves
        | OperationType::EndSponsoringFutureReserves
        | OperationType::RevokeSponsorship
        | OperationType::AccountMerge => Support::Classic,
        OperationType::InvokeHostFunction
        | OperationType::ExtendFootprintTtl
        | OperationType::RestoreFootprint => Support::Soroban,
        OperationType::Payment
        | OperationType::PathPaymentStrictReceive
        | OperationType::ManageSellOffer
        | OperationType::CreatePassiveSellOffer
        | OperationType::AllowTrust
        | OperationType::Inflation
        | OperationType::ManageData
        | OperationType::BumpSequence
        | OperationType::ManageBuyOffer
        | OperationType::PathPaymentStrictSend
        | OperationType::CreateClaimableBalance
        | OperationType::ClaimClaimableBalance
        | OperationType::Clawback
        | OperationType::ClawbackClaimableBalance
        | OperationType::LiquidityPoolDeposit
        | OperationType::LiquidityPoolWithdraw => Support::Excluded,
    }
}

pub(super) fn operation(operation: &Operation) -> R<()> {
    let kind = operation.body.discriminant();
    if support(kind) == Support::Excluded {
        return Err(format!("UNSUPPORTED_TRANSACTION: UNSUPPORTED_OPERATION: {kind:?} is outside the Env operation subset"));
    }
    Ok(())
}

/// Check the entire submitted body before admission, fees or queue insertion.
/// Shape constraints (empty/mixed/multiple Soroban ops) remain protocol rules.
pub(super) fn envelope(envelope: &TransactionEnvelope) -> R<()> {
    let operations = match envelope {
        TransactionEnvelope::TxV0(e) => &e.tx.operations,
        TransactionEnvelope::Tx(e) => &e.tx.operations,
        TransactionEnvelope::TxFeeBump(e) => match &e.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => &inner.tx.operations,
        },
    };
    for op in operations {
        operation(op)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pinned_native_enum_has_exactly_the_agreed_eight_classic_and_three_soroban_types() {
        let classic: Vec<_> = OperationType::VARIANTS
            .into_iter()
            .filter(|kind| support(*kind) == Support::Classic)
            .collect();
        assert_eq!(
            classic,
            vec![
                OperationType::CreateAccount,
                OperationType::SetOptions,
                OperationType::ChangeTrust,
                OperationType::AccountMerge,
                OperationType::BeginSponsoringFutureReserves,
                OperationType::EndSponsoringFutureReserves,
                OperationType::RevokeSponsorship,
                OperationType::SetTrustLineFlags
            ]
        );
        let host: Vec<_> = OperationType::VARIANTS
            .into_iter()
            .filter(|kind| support(*kind) == Support::Soroban)
            .collect();
        assert_eq!(
            host,
            vec![
                OperationType::InvokeHostFunction,
                OperationType::ExtendFootprintTtl,
                OperationType::RestoreFootprint
            ]
        );
        assert_eq!(OperationType::VARIANTS.len(), 27);
        assert_eq!(
            OperationType::VARIANTS
                .into_iter()
                .filter(|kind| support(*kind) == Support::Excluded)
                .count(),
            16
        );
    }
}
