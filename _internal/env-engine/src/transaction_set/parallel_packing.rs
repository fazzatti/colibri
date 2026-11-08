//! Core a9d72b0 ParallelTxSetBuilder.cpp's Stage, with explicit logical sets.
//! Copyright SDF/contributors, Apache-2.0. Candidate validity, footprint hashing,
//! priority and stage-count selection remain separate native responsibilities.
use super::*;
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

pub(crate) struct Transaction {
    pub id: usize,
    pub instructions: u32,
    pub conflicts: BTreeSet<usize>,
}

struct Cluster {
    id: usize,
    instructions: u64,
    conflicts: BTreeSet<usize>,
    transactions: BTreeSet<usize>,
    bin: Cell<usize>,
}

pub(crate) struct Stage {
    clusters: Vec<Rc<Cluster>>,
    bins: Vec<u64>,
    instructions: u64,
    instructions_per_cluster: u64,
    tried_compacting: bool,
    all_conflicts: BTreeSet<usize>,
    transaction_cluster: Vec<Option<usize>>,
}

impl Stage {
    pub(crate) fn new(clusters: u32, instructions_per_cluster: u64, count: usize) -> R<Self> {
        if clusters == 0 {
            return Err("parallel packing requires a nonzero native cluster limit".into());
        }
        Ok(Self {
            clusters: vec![],
            bins: vec![0; clusters as usize],
            instructions: 0,
            instructions_per_cluster,
            tried_compacting: false,
            all_conflicts: BTreeSet::new(),
            transaction_cluster: vec![None; count],
        })
    }

    fn conflicting(&self, transaction: &Transaction) -> BTreeSet<usize> {
        if !self.all_conflicts.contains(&transaction.id) {
            return BTreeSet::new();
        }
        transaction
            .conflicts
            .iter()
            .filter_map(|id| self.transaction_cluster[*id])
            .collect()
    }

    fn in_place(&mut self, cluster: &Cluster, saved: &[Rc<Cluster>]) -> bool {
        for old in saved {
            self.bins[old.bin.get()] = self.bins[old.bin.get()].wrapping_sub(old.instructions);
        }
        for (bin, used) in self.bins.iter_mut().enumerate() {
            if used.wrapping_add(cluster.instructions) <= self.instructions_per_cluster {
                *used = used.wrapping_add(cluster.instructions);
                cluster.bin.set(bin);
                return true;
            }
        }
        // A failed in-place attempt must restore the old bin accounting before
        // trying a complete repack or rolling the tentative merge back.
        for old in saved {
            self.bins[old.bin.get()] = self.bins[old.bin.get()].wrapping_add(old.instructions);
        }
        false
    }

    fn repack(&mut self) -> bool {
        let weights = self
            .clusters
            .iter()
            .map(|c| c.instructions)
            .collect::<Vec<_>>();
        let order = cluster_sort::decreasing(&weights);
        // Apply the exact permutation by cycles, moving clusters without
        // cloning their potentially large conflict/transaction sets.
        let mut destination = vec![0; order.len()];
        for (new, &old) in order.iter().enumerate() {
            destination[old] = new;
        }
        for i in 0..destination.len() {
            while destination[i] != i {
                let other = destination[i];
                self.clusters.swap(i, other);
                destination.swap(i, other);
            }
        }
        let mut bins = vec![0u64; self.bins.len()];
        let mut assigned = Vec::with_capacity(self.clusters.len());
        for cluster in &self.clusters {
            let fitting = bins.iter().position(|used| {
                used.wrapping_add(cluster.instructions) <= self.instructions_per_cluster
            });
            let Some(bin) = fitting else {
                // Core preserves the newly sorted cluster order on failure,
                // but does not publish partial new bin assignments.
                return false;
            };
            bins[bin] = bins[bin].wrapping_add(cluster.instructions);
            assigned.push(bin);
        }
        for (cluster, bin) in self.clusters.iter_mut().zip(assigned) {
            cluster.bin.set(bin);
        }
        self.bins = bins;
        true
    }

    fn rollback(&mut self, id: usize, saved: Vec<Rc<Cluster>>) -> R<()> {
        // Match Core's swap-pop of the merged cluster and append restoration.
        // Restoring the previous vector order instead would alter future ties.
        let position = self
            .clusters
            .iter()
            .position(|cluster| cluster.id == id)
            .ok_or("parallel packing lost the tentative merged cluster")?;
        self.clusters.swap_remove(position);
        self.clusters.extend(saved);
        Ok(())
    }

    fn commit(&mut self, transaction: &Transaction, cluster: &Cluster) {
        self.instructions = self
            .instructions
            .wrapping_add(u64::from(transaction.instructions));
        self.all_conflicts.extend(&transaction.conflicts);
        for &transaction_id in &cluster.transactions {
            self.transaction_cluster[transaction_id] = Some(cluster.id);
        }
    }

    pub(crate) fn try_add(&mut self, transaction: &Transaction) -> R<bool> {
        if transaction.id >= self.transaction_cluster.len()
            || self.transaction_cluster[transaction.id].is_some()
            || transaction
                .conflicts
                .iter()
                .any(|id| *id >= self.transaction_cluster.len())
        {
            return Err("invalid native parallel packing transaction identity".into());
        }
        let stage_limit = self
            .instructions_per_cluster
            .wrapping_mul(self.bins.len() as u64);
        if self
            .instructions
            .wrapping_add(u64::from(transaction.instructions))
            > stage_limit
        {
            return Ok(false);
        }
        let conflicting = self.conflicting(transaction);
        let merged_instructions = self
            .clusters
            .iter()
            .filter(|cluster| conflicting.contains(&cluster.id))
            .fold(u64::from(transaction.instructions), |sum, cluster| {
                sum.wrapping_add(cluster.instructions)
            });
        if merged_instructions > self.instructions_per_cluster {
            return Ok(false);
        }
        let mut cluster = Cluster {
            id: transaction.id,
            instructions: merged_instructions,
            conflicts: transaction.conflicts.clone(),
            transactions: BTreeSet::from([transaction.id]),
            bin: Cell::new(0),
        };
        let mut saved = vec![];
        let mut retained = Vec::with_capacity(self.clusters.len());
        for old in self.clusters.drain(..) {
            if conflicting.contains(&old.id) {
                cluster.conflicts.extend(&old.conflicts);
                cluster.transactions.extend(&old.transactions);
                saved.push(old);
            } else {
                retained.push(old);
            }
        }
        self.clusters = retained;
        let added = Rc::new(cluster);
        if self.in_place(&added, &saved) {
            self.clusters.push(Rc::clone(&added));
            self.commit(transaction, &added);
            return Ok(true);
        }
        self.clusters.push(Rc::clone(&added));
        if conflicting.is_empty() {
            if self.tried_compacting {
                self.rollback(transaction.id, saved)?;
                return Ok(false);
            }
            self.tried_compacting = true;
        }
        if !self.repack() {
            self.rollback(transaction.id, saved)?;
            return Ok(false);
        }
        self.commit(transaction, &added);
        Ok(true)
    }

    pub(crate) fn transactions(&self) -> Vec<Vec<usize>> {
        let mut bins = BTreeMap::new();
        let mut result: Vec<Vec<usize>> = vec![];
        for cluster in &self.clusters {
            let bin = *bins.entry(cluster.bin.get()).or_insert_with(|| {
                result.push(vec![]);
                result.len() - 1
            });
            result[bin].extend(&cluster.transactions);
        }
        result
    }
}

#[cfg(test)]
#[path = "parallel-packing/tests.rs"]
mod tests;
