//! Core a9d72b0 ParallelTxSetBuilder.cpp::prepareBuilderTxs.
//! Copyright SDF/contributors, Apache-2.0. Node hash collisions conservatively
//! create dependencies; exact-key disambiguation would change Core nomination.
use super::*;
use std::collections::BTreeSet;

struct Entry {
    hash: u64,
    transaction: usize,
    writable: bool,
}

fn connect(transactions: &mut [parallel_packing::Transaction], a: usize, b: usize) {
    // Distinct keys within one footprint may share their node bucket. Such a
    // collision must not give a transaction a dependency on itself.
    if a != b {
        transactions[a].conflicts.insert(b);
        transactions[b].conflicts.insert(a);
    }
}

/// Use the existing native envelope-resource representation. This prepares a
/// graph only: candidate authorization and resource validity remain prerequisites
/// for nomination, and no caller-provided hash or dependency is accepted here.
pub(crate) fn prepare(
    transactions: &[soroban_parallel::Transaction],
    node_hash_key: &[u8; 16],
) -> R<Vec<parallel_packing::Transaction>> {
    let mut result = Vec::with_capacity(transactions.len());
    let mut entries = Vec::new();
    for (id, transaction) in transactions.iter().enumerate() {
        let instructions = u32::try_from(transaction.resources[1])
            .map_err(|_| "parallel conflict input exceeds native instruction width")?;
        result.push(parallel_packing::Transaction {
            id,
            instructions,
            conflicts: BTreeSet::new(),
        });
        for (keys, writable) in [
            (&transaction.footprint.read_only, false),
            (&transaction.footprint.read_write, true),
        ] {
            for key in keys {
                entries.push(Entry {
                    hash: ledger_key_hash::ledger_key(node_hash_key, key)?,
                    transaction: id,
                    writable,
                });
            }
        }
    }
    // Equal-hash order is immaterial here: all RW/RW and RO/RW pairs are
    // visited and set insertion is commutative. Unlike cluster packing, this
    // does not require reproducing libc++'s equal-weight permutation.
    entries.sort_unstable_by_key(|entry| entry.hash);
    let mut start = 0;
    while start < entries.len() {
        let mut end = start + 1;
        while end < entries.len() && entries[end].hash == entries[start].hash {
            end += 1;
        }
        let mut read = Vec::new();
        let mut write = Vec::new();
        for entry in &entries[start..end] {
            if entry.writable {
                write.push(entry.transaction);
            } else {
                read.push(entry.transaction);
            }
        }
        for (i, &a) in write.iter().enumerate() {
            for &b in &write[i + 1..] {
                connect(&mut result, a, b);
            }
        }
        for &a in &read {
            for &b in &write {
                connect(&mut result, a, b);
            }
        }
        start = end;
    }
    Ok(result)
}

#[cfg(test)]
#[path = "parallel-conflict-tests.rs"]
mod tests;
