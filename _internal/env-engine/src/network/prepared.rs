//! Pure preparation boundary for the forthcoming immutable SDK settings value.
//! Core stored predicates/upstream normalization remain the shared authority.
//! Preparation is pure. Installation atomically configures an empty local world;
//! neither path clones source-network accounts, ledger sequence or history.
use super::*;

fn invalid_configuration_error(error: impl std::fmt::Display) -> String {
    format!("INVALID_NETWORK_CONFIGURATION: {error:#}")
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Context {
    protocol: u32,
    network_id: [u8; 32],
    base_fee: u32,
    base_reserve: u32,
}

fn parse(
    world: &World,
    request: &Value,
    blobs: &[Vec<u8>],
) -> R<(Context, CapturedNetwork, NetworkConfig)> {
    let fields = request
        .as_object()
        .ok_or("invalid prepared settings request")?;
    if fields.keys().any(|k| {
        !matches!(
            k.as_str(),
            "op" | "context" | "settings" | "ledgerEntries" | "provenance"
        )
    }) {
        return Err("UNKNOWN_PREPARED_SETTINGS_FIELD".into());
    }
    let context: Context = serde_json::from_value(request["context"].clone())
        .map_err(|e| format!("INVALID_SETTINGS_CONTEXT: {e}"))?;
    if context.protocol != PROFILE.1 {
        return Err("INCOMPATIBLE_NETWORK_SETTINGS_PROTOCOL".into());
    }
    // Core Upgrades.cpp595/601 uses the full nonzero uint32 range. This is
    // header configuration, not Soroban rent or an account's reserve balance.
    if context.base_fee == 0 || context.base_reserve == 0 {
        return Err("INVALID_SETTINGS_CONTEXT: zero base fee/reserve".into());
    }
    let settings = indexed_blobs(&request["settings"], blobs)?;
    let entries = request
        .get("ledgerEntries")
        .map(|r| indexed_blobs(r, blobs))
        .transpose()?;
    let references = request["settings"]
        .as_array()
        .unwrap()
        .iter()
        .chain(
            request
                .get("ledgerEntries")
                .and_then(Value::as_array)
                .into_iter()
                .flatten(),
        )
        .map(|v| v.as_u64().unwrap())
        .collect::<Vec<_>>();
    let unique = references
        .iter()
        .copied()
        .collect::<std::collections::BTreeSet<_>>();
    if references.len() != blobs.len() || unique.len() != blobs.len() {
        return Err("INVALID_SETTINGS_BLOB_OWNERSHIP".into());
    }
    let captured = complete::capture_complete(
        context.protocol,
        request["provenance"].clone(),
        settings,
        entries,
        world.config.sequence,
    )?;
    let cfg = NetworkConfig::load_from_snapshot(&SettingsSource(&captured))
        .map_err(invalid_configuration_error)?;
    Ok((context, captured, cfg))
}

fn identity(context: &Context, captured: &CapturedNetwork) -> R<String> {
    let mut digest = Sha256::new();
    digest.update(b"colibri-prepared-network-settings-v1\0");
    digest.update(
        serde_json::to_vec(&json!([
            PROFILE.0,
            PROFILE.1,
            PROFILE.2,
            "stellar-xdr-28.0.0",
            context
        ]))
        .map_err(json_error)?,
    );
    for bytes in captured.settings.values() {
        digest.update((bytes.len() as u64).to_be_bytes());
        digest.update(bytes);
    }
    Ok(digest
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>())
}

pub(super) fn world_fingerprint(world: &World) -> R<String> {
    let context = Context {
        protocol: world.config.protocol,
        network_id: world
            .config
            .network
            .clone()
            .try_into()
            .map_err(|_| "invalid network identity")?,
        base_fee: world.config.base_fee,
        base_reserve: world.config.base_reserve,
    };
    identity(
        &context,
        world
            .captured
            .as_ref()
            .ok_or("missing prepared configuration")?,
    )
}

fn encode(
    context: &Context,
    captured: &CapturedNetwork,
    cfg: &NetworkConfig,
) -> R<(Value, Vec<Vec<u8>>)> {
    let fingerprint = identity(context, captured)?;
    let mut output = Vec::new();
    let settings = captured
        .settings
        .values()
        .map(|bytes| push(&mut output, bytes.clone()))
        .collect::<Vec<_>>();
    let entries = captured
        .ledger_entries
        .values()
        .map(|bytes| push(&mut output, bytes.clone()))
        .collect::<Vec<_>>();
    let mut normalized = parameters(cfg);
    normalized["cpuCostParams"] = json!(push(&mut output, xdr(&cfg.cpu_cost_params)?));
    normalized["memoryCostParams"] = json!(push(&mut output, xdr(&cfg.memory_cost_params)?));
    Ok((
        json!({"ok":true,"preparedSettings":{"schema":1,"fingerprint":fingerprint,
        "context":context,"provenance":captured.provenance,"settings":settings,
        "ledgerEntries":entries,"ledgerMetadata":captured.ledger_metadata,
        "parameters":normalized,"pricingWindow":"fixed-input"}}),
        output,
    ))
}

pub(crate) fn packet(
    world: &World,
    request: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    let (context, captured, cfg) = parse(world, request, blobs)?;
    encode(&context, &captured, &cfg)
}

pub(crate) fn install(
    world: &mut World,
    request: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    if !world.entries.is_empty()
        || !world.archive.is_empty()
        || !world.ttl_entries.is_empty()
        || (world.captured.is_some() && !world.default_resources)
        || world.config.counter != 0
    {
        return Err("SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD".into());
    }
    let (context, mut captured, cfg) = parse(world, request, blobs)?;
    let output = encode(&context, &captured, &cfg)?;
    let mut next = world.clone();
    next.config.protocol = context.protocol;
    next.config.network = context.network_id.to_vec();
    next.config.base_fee = context.base_fee;
    next.config.base_reserve = context.base_reserve;
    transaction_set::local_context::reconfigure(&world.config, &mut next.config, &json!({}))?;
    captured.prepared = true;
    next.captured = Some(captured);
    next.default_resources = false;
    next.creation_policy_pending = false;
    // Preserve the independently selected local clock, sequence, seed and policy.
    ledger_info(&next)?;
    network_config(&next)?;
    if let Some(queue) = &next.pending_queue {
        queue.compatible(&next)?;
    }
    check_snapshot_capacity(&next)?;
    *world = next;
    Ok(output)
}

#[cfg(test)]
mod error_tests {
    use super::*;

    #[test]
    fn private_prepared_error_conversion_preserves_actual_loader_failure() {
        let world = network::default_world(Config::default()).unwrap();
        let before = configuration_fingerprint(&world).unwrap();
        let mut missing = world.captured.clone().unwrap();
        missing.ledger_entries.clear();
        // Public preparation rejects incomplete settings earlier. Test the
        // downstream error adapter directly, using the real upstream loader.
        let error = NetworkConfig::load_from_snapshot(&SettingsSource(&missing))
            .err()
            .expect("missing configuration entries must fail upstream");
        let diagnostic = format!("{error:#}");
        assert!(!diagnostic.is_empty());
        assert_eq!(
            invalid_configuration_error(error),
            format!("INVALID_NETWORK_CONFIGURATION: {diagnostic}")
        );
        assert_eq!(configuration_fingerprint(&world).unwrap(), before);
        assert!(NetworkConfig::load_from_snapshot(&SettingsSource(
            world.captured.as_ref().unwrap()
        ))
        .is_ok());
    }
}
