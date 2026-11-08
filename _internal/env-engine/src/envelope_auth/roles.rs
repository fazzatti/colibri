//! P28/P29 transaction and operation proof roles from TransactionFrame and
//! OperationFrame at Core a9d72b0. Structural validity remains a caller phase.
use super::*;

pub(crate) fn threshold(operation: &Operation) -> R<Threshold> {
    operation_support::operation(operation)?;
    Ok(match &operation.body {
        OperationBody::AccountMerge(_) => Threshold::High,
        OperationBody::SetOptions(op)
            if op.master_weight.is_some()
                || op.low_threshold.is_some()
                || op.med_threshold.is_some()
                || op.high_threshold.is_some()
                || op.signer.is_some() =>
        {
            Threshold::High
        }
        OperationBody::ExtendFootprintTtl(_)
        | OperationBody::RestoreFootprint(_)
        | OperationBody::SetTrustLineFlags(_) => Threshold::Low,
        OperationBody::CreateAccount(_)
        | OperationBody::ChangeTrust(_)
        | OperationBody::SetOptions(_)
        | OperationBody::BeginSponsoringFutureReserves(_)
        | OperationBody::EndSponsoringFutureReserves
        | OperationBody::RevokeSponsorship(_)
        | OperationBody::InvokeHostFunction(_) => Threshold::Medium,
        _ => return Err("UNSUPPORTED_TRANSACTION: operation proof role is not implemented".into()),
    })
}

pub(crate) fn extra_signers(
    checker: &mut SignatureChecker<'_>,
    conditions: &Preconditions,
) -> bool {
    let Preconditions::V2(conditions) = conditions else {
        return true;
    };
    if conditions.extra_signers.is_empty() {
        return true;
    }
    let signers: Vec<_> = conditions
        .extra_signers
        .iter()
        .map(|key| Signer {
            key: key.clone(),
            weight: 1,
        })
        .collect();
    checker.check_signers(&signers, signers.len() as u32)
}

pub(crate) fn operation(
    checker: &mut SignatureChecker<'_>,
    transaction_source: &AccountId,
    operation: &Operation,
    account: Option<&AccountEntry>,
) -> R<Option<OperationResult>> {
    let expected = operation
        .source_account
        .as_ref()
        .map(accounts::from_muxed)
        .unwrap_or_else(|| transaction_source.clone());
    let valid = if let Some(account) = account {
        if account.account_id != expected {
            return Err("operation authorization account mismatch".into());
        }
        checker.check_account(account, threshold(operation)?)
    } else if let Some(source) = &operation.source_account {
        let PublicKey::PublicKeyTypeEd25519(key) = accounts::from_muxed(source).0;
        // Core checkSignatureNoAccount: an explicit future operation source can
        // supply its real public-key proof before an earlier op creates it.
        checker.check_signers(
            &[Signer {
                key: SignerKey::Ed25519(key),
                weight: 1,
            }],
            0,
        )
    } else {
        return Ok(Some(OperationResult::OpNoAccount));
    };
    Ok(if valid {
        None
    } else {
        Some(OperationResult::OpBadAuth)
    })
}
