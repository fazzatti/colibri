//! Shared staged ledger-header upgrades; transactions use the old header.
use super::*;

/// Explicit test-ledger header upgrades. Transactions use the old header; the
/// upgrade is committed before post-close queue validation, as in Core.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LedgerUpgrade {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_fee: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_reserve: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_tx_set_size: Option<u32>,
}
pub(crate) fn parse(value: &Value) -> R<Option<LedgerUpgrade>> {
    if value.is_null() {
        return Ok(None);
    }
    let patch: LedgerUpgrade = serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
    let values = [patch.base_fee, patch.base_reserve, patch.max_tx_set_size];
    if values.iter().all(Option::is_none) || values.iter().any(|n| *n == Some(0)) {
        return Err("invalid or empty native ledger upgrade".into());
    }
    Ok(Some(patch))
}
pub(crate) fn apply(world: &mut World, patch: &LedgerUpgrade) -> R<()> {
    if let Some(fee) = patch.base_fee {
        world.config.base_fee = fee;
    }
    if let Some(reserve) = patch.base_reserve {
        world.config.base_reserve = reserve;
    }
    if let Some(limit) = patch.max_tx_set_size {
        world
            .config
            .classic_planning_context
            .as_mut()
            .ok_or("missing upgrade ledger context")?
            .maximum_operations = limit;
    }
    info(&world.config)?;
    config(&world.config)?;
    Ok(())
}
