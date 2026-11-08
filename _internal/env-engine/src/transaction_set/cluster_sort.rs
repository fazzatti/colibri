//! Node-local cluster permutation from pinned libc++'s non-branchless sort.
//! LLVM Project, Apache-2.0 WITH LLVM-exception; adapted from SDK 27.0
//! __algorithm/{sort,make_heap,sift_down,pop_heap,sift_up}.h.
//!
//! Core sorts Cluster pointers by instructions alone. Equal-weight permutation
//! can affect a later packing attempt, so Rust's unspecified unstable sort is
//! not a substitute. This policy is explicitly platform-pinned, not consensus
//! ordering or a prediction of another proposer's local standard library.

struct Sort<'a> {
    weights: &'a [u64],
    order: Vec<usize>,
}

impl Sort<'_> {
    fn less(&self, a: usize, b: usize) -> bool {
        self.weights[a] > self.weights[b]
    }

    fn sort3(&mut self, x: usize, y: usize, z: usize) {
        if !self.less(self.order[y], self.order[x]) {
            if self.less(self.order[z], self.order[y]) {
                self.order.swap(y, z);
                if self.less(self.order[y], self.order[x]) {
                    self.order.swap(x, y);
                }
            }
        } else if self.less(self.order[z], self.order[y]) {
            self.order.swap(x, z);
        } else {
            self.order.swap(x, y);
            if self.less(self.order[z], self.order[y]) {
                self.order.swap(y, z);
            }
        }
    }

    // libc++'s guarded/unguarded insertion variants produce the same stable
    // permutation. Retain the bounds check rather than emulate unchecked reads.
    fn insertion(&mut self, first: usize, last: usize) {
        for i in first + 1..last {
            let value = self.order[i];
            let mut hole = i;
            while hole > first && self.less(value, self.order[hole - 1]) {
                self.order[hole] = self.order[hole - 1];
                hole -= 1;
            }
            self.order[hole] = value;
        }
    }

    fn incomplete(&mut self, first: usize, last: usize) -> bool {
        if last - first <= 5 {
            self.insertion(first, last);
            return true;
        }
        self.sort3(first, first + 1, first + 2);
        let mut moved = 0;
        for i in first + 3..last {
            let value = self.order[i];
            if self.less(value, self.order[i - 1]) {
                let mut hole = i;
                loop {
                    self.order[hole] = self.order[hole - 1];
                    hole -= 1;
                    if hole == first || !self.less(value, self.order[hole - 1]) {
                        break;
                    }
                }
                self.order[hole] = value;
                moved += 1;
                if moved == 8 {
                    return i + 1 == last;
                }
            }
        }
        true
    }

    fn partition_right(&mut self, first: usize, last: usize) -> (usize, bool) {
        let pivot = self.order[first];
        let mut left = first + 1;
        let mut right = last;
        while self.less(self.order[left], pivot) {
            left += 1;
        }
        if left == first + 1 {
            while left < right {
                right -= 1;
                if self.less(self.order[right], pivot) {
                    break;
                }
            }
        } else {
            loop {
                right -= 1;
                if self.less(self.order[right], pivot) {
                    break;
                }
            }
        }
        let already = left >= right;
        while left < right {
            self.order.swap(left, right);
            loop {
                left += 1;
                if !self.less(self.order[left], pivot) {
                    break;
                }
            }
            loop {
                right -= 1;
                if self.less(self.order[right], pivot) {
                    break;
                }
            }
        }
        self.order[first] = self.order[left - 1];
        self.order[left - 1] = pivot;
        (left - 1, already)
    }

    fn partition_left(&mut self, first: usize, last: usize) -> usize {
        let pivot = self.order[first];
        let mut left = first;
        let mut right = last;
        if self.less(pivot, self.order[last - 1]) {
            loop {
                left += 1;
                if self.less(pivot, self.order[left]) {
                    break;
                }
            }
        } else {
            loop {
                left += 1;
                if left >= right || self.less(pivot, self.order[left]) {
                    break;
                }
            }
        }
        if left < right {
            loop {
                right -= 1;
                if !self.less(pivot, self.order[right]) {
                    break;
                }
            }
        }
        while left < right {
            self.order.swap(left, right);
            loop {
                left += 1;
                if self.less(pivot, self.order[left]) {
                    break;
                }
            }
            loop {
                right -= 1;
                if !self.less(pivot, self.order[right]) {
                    break;
                }
            }
        }
        self.order[first] = self.order[left - 1];
        self.order[left - 1] = pivot;
        left
    }

    fn sift_down(&mut self, first: usize, len: usize, mut hole: usize) {
        if len < 2 || hole > (len - 2) / 2 {
            return;
        }
        let top = self.order[first + hole];
        loop {
            let mut child = 2 * hole + 1;
            if child + 1 < len
                && self.less(self.order[first + child], self.order[first + child + 1])
            {
                child += 1;
            }
            if self.less(self.order[first + child], top) {
                break;
            }
            self.order[first + hole] = self.order[first + child];
            hole = child;
            if hole > (len - 2) / 2 {
                break;
            }
        }
        self.order[first + hole] = top;
    }

    fn heap(&mut self, first: usize, last: usize) {
        let len = last - first;
        for hole in (0..=(len - 2) / 2).rev() {
            self.sift_down(first, len, hole);
        }
        for len in (2..=len).rev() {
            let top = self.order[first];
            let mut hole = 0;
            loop {
                let mut child = 2 * hole + 1;
                if child + 1 < len
                    && self.less(self.order[first + child], self.order[first + child + 1])
                {
                    child += 1;
                }
                self.order[first + hole] = self.order[first + child];
                hole = child;
                if hole > (len - 2) / 2 {
                    break;
                }
            }
            if hole == len - 1 {
                self.order[first + hole] = top;
            } else {
                let value = self.order[first + len - 1];
                self.order[first + len - 1] = top;
                self.sift_up(first, hole, value);
            }
        }
    }

    // The same bounded primitive handles a fresh heap insertion. During a
    // valid pop, the replacement is never a new minimum; testing insertion
    // exercises the root bound without constructing an invalid heap for pop.
    fn sift_up(&mut self, first: usize, mut hole: usize, value: usize) {
        while hole > 0 && self.less(self.order[first + (hole - 1) / 2], value) {
            self.order[first + hole] = self.order[first + (hole - 1) / 2];
            hole = (hole - 1) / 2;
        }
        self.order[first + hole] = value;
    }

    fn introsort(&mut self, mut first: usize, mut last: usize, mut depth: u32, mut leftmost: bool) {
        loop {
            let len = last - first;
            if len < 24 {
                self.insertion(first, last);
                return;
            }
            if depth == 0 {
                self.heap(first, last);
                return;
            }
            depth -= 1;
            let half = len / 2;
            if len > 128 {
                self.sort3(first, first + half, last - 1);
                self.sort3(first + 1, first + half - 1, last - 2);
                self.sort3(first + 2, first + half + 1, last - 3);
                self.sort3(first + half - 1, first + half, first + half + 1);
                self.order.swap(first, first + half);
            } else {
                self.sort3(first + half, first, last - 1);
            }
            if !leftmost && !self.less(self.order[first - 1], self.order[first]) {
                first = self.partition_left(first, last);
                continue;
            }
            let (pivot, already) = self.partition_right(first, last);
            if already {
                let left_sorted = self.incomplete(first, pivot);
                if self.incomplete(pivot + 1, last) {
                    if left_sorted {
                        return;
                    }
                    last = pivot;
                    continue;
                } else if left_sorted {
                    first = pivot + 1;
                    continue;
                }
            }
            self.introsort(first, pivot, depth, leftmost);
            leftmost = false;
            first = pivot + 1;
        }
    }
}

pub(crate) fn decreasing(weights: &[u64]) -> Vec<usize> {
    let mut sorter = Sort {
        weights,
        order: (0..weights.len()).collect(),
    };
    if !weights.is_empty() {
        sorter.introsort(0, weights.len(), 2 * weights.len().ilog2(), true);
    }
    sorter.order
}

#[cfg(test)]
#[path = "cluster-sort/tests.rs"]
mod tests;
