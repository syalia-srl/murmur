// Murmur contributors added contextual decoder scores on 2026-12-27.
// SPDX-License-Identifier: GPL-3.0-or-later
use alloc::{collections::BTreeMap, string::String, vec::Vec};

/// Each language has its own output rows. Each entry maps an already
/// emitted word prefix to the rows that can extend it toward a hint.
#[derive(Default)]
pub(crate) struct Bias(BTreeMap<String, Vec<(usize, f32)>>);

impl Bias {
    pub fn new(pieces: &[String], ids: &[u32], hints: &str) -> Self {
        let mut rows = BTreeMap::<String, Vec<usize>>::new();
        for (row, &id) in ids.iter().enumerate().skip(1) {
            if let Some(piece) = pieces.get(id as usize) {
                rows.entry(piece.to_lowercase()).or_default().push(row);
            }
        }
        let mut scores = BTreeMap::<String, BTreeMap<usize, f32>>::new();
        for hint in hints.split_whitespace() {
            let word = alloc::format!("▁{}", hint.to_lowercase());
            for (i, _) in word.char_indices() {
                for (j, c) in word[i..].char_indices().take(64) {
                    let end = i + j + c.len_utf8();
                    if let Some(indices) = rows.get(&word[i..end]) {
                        let bonus: f32 = if end == word.len() { 2.0 } else { 0.65 };
                        for &row in indices {
                            let score = scores
                                .entry(word[..i].into())
                                .or_default()
                                .entry(row)
                                .or_default();
                            *score = score.max(bonus);
                        }
                    }
                }
            }
        }
        Self(
            scores
                .into_iter()
                .map(|(k, v)| (k, v.into_iter().collect()))
                .collect(),
        )
    }

    pub fn apply(&self, pieces: &[String], history: &[u32], logits: &mut [f32]) {
        if self.0.is_empty() {
            return;
        }
        let add = |scores: &mut [f32], prefix: &str| {
            if let Some(rows) = self.0.get(prefix) {
                for &(row, bonus) in rows {
                    scores[row] += bonus;
                }
            }
        };
        add(logits, "");
        let start = history
            .iter()
            .rposition(|&id| pieces.get(id as usize).is_some_and(|p| p.starts_with('▁')));
        if let Some(i) = start {
            let mut prefix = String::new();
            for &id in &history[i..] {
                if let Some(piece) = pieces.get(id as usize) {
                    prefix.push_str(piece);
                }
            }
            add(logits, &prefix.to_lowercase());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hint_changes_a_close_ranking_but_strong_evidence_wins() {
        let pieces = ["", "▁dock", "er", "▁doctor", "▁Docker"].map(String::from);
        let ids = [0, 3, 4, 1, 2];
        let bias = Bias::new(&pieces, &ids, "docker Docker");
        let mut scores = [0., 4., 3., 1., 1.];
        assert!(scores[1] > scores[2]);
        bias.apply(&pieces, &[], &mut scores);
        assert_eq!(scores, [0., 4., 5., 1.65, 1.]);
        let mut scores = [0., 7., 3., 1., 1.];
        bias.apply(&pieces, &[1], &mut scores);
        assert_eq!(scores, [0., 7., 5., 1.65, 3.]);
    }
}
