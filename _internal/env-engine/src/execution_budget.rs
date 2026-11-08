//! Explicit test execution budgets, separate from canonical declaration limits.
//! Stored settings/cost coefficients remain intact; an override is never parity proof.
use super::*;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Limits {
    pub cpu_instructions: u64,
    pub memory_bytes: u32,
}

impl Limits {
    pub(super) fn validate(&self) -> R<()> {
        if self.cpu_instructions > MAX_SAFE_INTEGER {
            return Err("INVALID_EXECUTION_BUDGET_OVERRIDE".into());
        }
        // Zero is an intentional execution-failure boundary, not a missing limit.
        Ok(())
    }
}

/// Only execution/estimation reads this derived configuration. Admission and
/// declaration validation always read the complete original network_config.
pub(super) fn config(world: &World) -> R<NetworkConfig> {
    let mut cfg = network_config(world)?;
    if let Some(limits) = &world.execution_budget_override {
        limits.validate()?;
        cfg.tx_max_instructions = limits.cpu_instructions as i64;
        cfg.tx_memory_limit = limits.memory_bytes;
    }
    Ok(cfg)
}

pub(super) fn view(world: &World) -> R<Value> {
    let cfg = config(world)?;
    Ok(json!({"override":world.execution_budget_override,
        "effective":{"cpuInstructions":cfg.tx_max_instructions,"memoryBytes":cfg.tx_memory_limit},
        "configurationFingerprint":configuration_fingerprint(world)?}))
}

pub(super) fn packet(
    world: &mut World,
    request: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    let fields = request
        .as_object()
        .ok_or("INVALID_EXECUTION_BUDGET_REQUEST")?;
    let set = request["op"] == "execution_budget_set";
    if !blobs.is_empty()
        || fields.len() != if set { 2 } else { 1 }
        || (set && !fields.contains_key("override"))
        || (!set && request["op"] != "execution_budget_get")
    {
        return Err("INVALID_EXECUTION_BUDGET_REQUEST".into());
    }
    let mut next = world.clone();
    if set {
        next.execution_budget_override = serde_json::from_value(request["override"].clone())
            .map_err(|_| "INVALID_EXECUTION_BUDGET_OVERRIDE")?;
        if let Some(limits) = &next.execution_budget_override {
            limits.validate()?;
        }
        if let Some(queue) = &next.pending_queue {
            queue.compatible(&next)?;
        }
        check_snapshot_capacity(&next)?;
    }
    let result = view(&next)?;
    if set {
        next.creation_plan = None;
        *world = next;
    }
    Ok((json!({"ok":true,"executionBudget":result}), vec![]))
}
