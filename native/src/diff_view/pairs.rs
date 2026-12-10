use super::model::{Hunk, Line, LineKind};
use super::words;

const MAX_COMPARISONS: usize = 4096;
const MIN_GAIN: f64 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SplitRow {
    Line(usize),
    Pair { del: usize, add: usize },
}

impl Hunk {
    pub fn split_rows(&self) -> impl Iterator<Item = SplitRow> + '_ {
        self.lines.iter().enumerate().filter_map(|(i, l)| match (l.kind, l.pair) {
            (LineKind::Added, Some(_)) => None,
            (LineKind::Removed, Some(add)) => Some(SplitRow::Pair { del: i, add }),
            _ => Some(SplitRow::Line(i)),
        })
    }
}

pub(super) fn pair_lines(hunks: &mut [Hunk]) {
    for h in hunks {
        let mut lines = Vec::with_capacity(h.lines.len());
        let mut run = (Vec::new(), Vec::new());
        for mut l in std::mem::take(&mut h.lines) {
            l.pair = None;
            l.changes.clear();
            match l.kind {
                LineKind::Removed => run.0.push(l),
                LineKind::Added => run.1.push(l),
                LineKind::Context => {
                    push_run(&mut lines, &mut run);
                    lines.push(l);
                }
            }
        }
        push_run(&mut lines, &mut run);
        h.lines = lines;
    }
}

fn push_run(lines: &mut Vec<Line>, run: &mut (Vec<Line>, Vec<Line>)) {
    let blocks = blocks(&run.0, &run.1);
    let (mut removed, mut added) = (std::mem::take(&mut run.0).into_iter(), std::mem::take(&mut run.1).into_iter());
    for (d, a) in blocks {
        let start = lines.len();
        lines.extend(removed.by_ref().take(d));
        lines.extend(added.by_ref().take(a));
        for k in 0..d.min(a) {
            let (i, j) = (start + k, start + d + k);
            let (old, new) = words::words(&lines[i].text, &lines[j].text);
            lines[i].pair = Some(j);
            lines[i].changes = old.into_iter().collect();
            lines[j].pair = Some(i);
            lines[j].changes = new.into_iter().collect();
        }
    }
}

fn blocks(removed: &[Line], added: &[Line]) -> Vec<(usize, usize)> {
    let (d, a) = (removed.len(), added.len());
    let (pairs, surplus) = (d.min(a), d.abs_diff(a));
    if pairs == 0 || surplus == 0 || pairs * (surplus + 1) > MAX_COMPARISONS {
        return vec![(d, a)];
    }
    let (removed, added): (Vec<Vec<u16>>, Vec<Vec<u16>>) = (removed.iter().map(stripped).collect(), added.iter().map(stripped).collect());
    let longer_added = a > d;
    let mut best = (0, -1.0);
    for offset in 0..=surplus {
        let (shift_removed, shift_added) = if longer_added { (0, offset) } else { (offset, 0) };
        let score: f64 = (0..pairs).map(|k| similarity(&removed[k + shift_removed], &added[k + shift_added])).sum();
        if offset == 0 {
            best = (0, score + pairs as f64 * MIN_GAIN);
        } else if score > best.1 {
            best = (offset, score);
        }
    }
    let offset = best.0;
    if offset == 0 {
        return vec![(d, a)];
    }
    let blocks = if longer_added { [(0, offset), (pairs, pairs), (0, a - pairs - offset)] } else { [(offset, 0), (pairs, pairs), (d - pairs - offset, 0)] };
    blocks.into_iter().filter(|&(d, a)| d + a > 0).collect()
}

fn stripped(l: &Line) -> Vec<u16> {
    let mut out = Vec::with_capacity(l.text.len());
    let mut buf = [0; 2];
    for c in l.text.chars().filter(|&c| !js_space(c)) {
        out.extend_from_slice(c.encode_utf16(&mut buf));
    }
    out
}

fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn similarity(a: &[u16], b: &[u16]) -> f64 {
    if a == b {
        return 1.0;
    }
    let (max, min) = (a.len().max(b.len()), a.len().min(b.len()));
    if min == 0 {
        return 0.0;
    }
    let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suffix = a.iter().rev().zip(b.iter().rev()).take(min - prefix).take_while(|(x, y)| x == y).count();
    (prefix + suffix) as f64 / max as f64
}
