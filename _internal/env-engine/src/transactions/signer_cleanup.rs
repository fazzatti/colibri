//! Native Soroban fee/sequence/one-time signer phases. Signer removal reuses
//! Classic Core a9d72b0 transaction and sponsorship authority, Apache-2.0.
use super::*;
pub(super) type Phase = (Vec<u8>, LedgerEntry, LedgerEntry);
fn key(identity: &AccountId) -> R<Vec<u8>> {
    xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: identity.clone(),
    }))
}
fn load(world: &World, key: &[u8]) -> R<LedgerEntry> {
    read(
        &world
            .entries
            .get(key)
            .ok_or("missing signer-phase account")?
            .0,
    )
}
fn store(world: &mut World, entry: LedgerEntry) -> R<()> {
    world
        .entries
        .insert(xdr(&entry.to_key())?, (xdr(&entry)?, None));
    Ok(())
}
fn record(before: &World, after: &World, phases: &mut Vec<Phase>) -> R<()> {
    for (key, old) in &before.entries {
        let next = after
            .entries
            .get(key)
            .ok_or("signer cleanup removed an account")?;
        if old != next {
            phases.push((key.clone(), read(&old.0)?, read(&next.0)?));
        }
    }
    Ok(())
}
fn cleanup(
    world: &mut World,
    identities: &BTreeSet<AccountId>,
    hash: [u8; 32],
    phases: &mut Vec<Phase>,
) -> R<()> {
    let before = world.clone();
    classic::remove_soroban_one_time(world, identities, hash)?;
    record(&before, world, phases)
}
fn one_time(world: &World, identities: &BTreeSet<AccountId>) -> R<bool> {
    for identity in identities {
        if let Some((bytes, _)) = world.entries.get(&key(identity)?) {
            let entry: LedgerEntry = read(bytes)?;
            if authorization::supported_account(&entry)?
                .signers
                .iter()
                .any(|s| matches!(s.key, SignerKey::PreAuthTx(_)))
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
/// Keep the established combined reservation model for persistent accounts.
/// One-time accounts retain separate actual reservation, outer cleanup,
/// inner sequence and inner cleanup pairs. A failed operation rolls back to
/// the returned world, so it cannot resurrect a consumed matching signer.
pub(super) fn prepare(
    world: &World,
    admission: &Admission,
    reserved: i64,
) -> R<(World, Vec<Phase>, bool)> {
    let source = source_account(&admission.tx);
    let LedgerEntryData::Account(payer) = &admission.original_entry.data else {
        return Err("invalid admitted payer".into());
    };
    let identities = BTreeSet::from([
        source.clone(),
        admission.operation_source.clone(),
        payer.account_id.clone(),
    ]);
    let one_time = one_time(world, &identities)?;
    let sequence = Some((
        admission.tx.seq_num.0,
        decimal_u64(&world.config.timestamp)?,
    ));
    let payer_sequence = if !one_time && admission.sequence_source.is_none() {
        sequence
    } else {
        None
    };
    let reserved_payer = charged_account(
        &admission.original_entry,
        -reserved,
        payer_sequence,
        world.config.sequence,
    )?;
    let mut retained = world.clone();
    store(&mut retained, reserved_payer.clone())?;
    let mut phases = vec![(
        admission.key.clone(),
        admission.original_entry.clone(),
        reserved_payer,
    )];
    if one_time {
        // FeeBumpTransactionFrame removes the outer-domain signer before the
        // inner sequence/signature phase, even when payer == inner source.
        if let Some(hash) = admission.outer_authorization_hash {
            let payer_key = key(&payer.account_id)?;
            let before = load(&retained, &payer_key)?;
            let previous = phases.len();
            cleanup(
                &mut retained,
                &BTreeSet::from([payer.account_id.clone()]),
                hash,
                &mut phases,
            )?;
            if phases.len() == previous {
                // Core's outer mutable payer load is retained even when its
                // matching signer is absent, without fabricating a removal.
                phases.push((payer_key, before.clone(), before));
            }
        }
        let before_inner = retained.clone();
        let source_key = key(&source)?;
        let original = load(&retained, &source_key)?;
        let changed = charged_account(&original, 0, sequence, world.config.sequence)?;
        store(&mut retained, changed)?;
        let envelope = TransactionEnvelope::Tx(TransactionV1Envelope {
            tx: admission.tx.clone(),
            signatures: VecM::default(),
        });
        let network = world
            .config
            .network
            .as_slice()
            .try_into()
            .map_err(|_| "invalid signature network id")?;
        let inner_hash = envelope_auth::envelope_hash(network, &envelope)?;
        classic::remove_soroban_one_time(
            &mut retained,
            &BTreeSet::from([source, admission.operation_source.clone()]),
            inner_hash,
        )?;
        // Core commits inner sequence and all matching inner-domain signer
        // removals as one pre-application phase, then rolls back only body work.
        record(&before_inner, &retained, &mut phases)?;
    } else if let Some((key, original)) = &admission.sequence_source {
        let changed = charged_account(original, 0, sequence, world.config.sequence)?;
        store(&mut retained, changed.clone())?;
        phases.push((key.clone(), original.clone(), changed));
    }
    Ok((retained, phases, one_time))
}
