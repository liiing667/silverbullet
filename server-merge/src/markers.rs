use std::fmt::Write as _;

use sha2::{Digest, Sha256};

pub(crate) fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        write!(hex, "{byte:02x}").expect("writing to a String cannot fail");
    }
    hex
}

fn fenced_lines(text: &str) -> Vec<bool> {
    let mut mask = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        let spaces = line.bytes().take_while(|b| *b == b' ').count();
        let candidate = if spaces <= 3 { &line[spaces..] } else { line };
        if let Some((fence_char, fence_len)) = fence {
            let run = candidate.chars().take_while(|c| *c == fence_char).count();
            let closing = run >= fence_len && candidate[run..].trim().is_empty();
            if closing {
                fence = None;
                mask.push(false);
            } else {
                mask.push(true);
            }
            continue;
        }
        let run = candidate
            .chars()
            .take_while(|c| matches!(c, '`' | '~'))
            .count();
        if run >= 3 {
            fence = Some((candidate.chars().next().unwrap(), run));
        }
        mask.push(false);
    }
    mask
}

/// Any unresolved SB start marker, complete or truncated, outside a fenced
/// documentation example.
pub fn contains_conflict_markers(text: &str) -> bool {
    let fence_mask = fenced_lines(text);
    text.lines()
        .enumerate()
        .any(|(index, line)| !fence_mask[index] && line.starts_with("<<<<<<< SB sha256:"))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn render_conflict(
    base_chunk: &[&str],
    a_chunk: &[&str],
    a_hash: &str,
    b_chunk: &[&str],
    b_hash: &str,
    base_hash: &str,
    out: &mut String,
) {
    let (lower_hash, lower_chunk, higher_hash, higher_chunk) = if a_hash <= b_hash {
        (a_hash, a_chunk, b_hash, b_chunk)
    } else {
        (b_hash, b_chunk, a_hash, a_chunk)
    };

    out.push_str("<<<<<<< SB sha256:");
    out.push_str(lower_hash);
    out.push('\n');
    push_hunk_body(out, lower_chunk);

    out.push_str("||||||| SB BASE sha256:");
    out.push_str(base_hash);
    out.push('\n');
    push_hunk_body(out, base_chunk);

    out.push_str("=======\n");
    push_hunk_body(out, higher_chunk);

    out.push_str(">>>>>>> SB sha256:");
    out.push_str(higher_hash);
    out.push('\n');
}

fn push_hunk_body(out: &mut String, lines: &[&str]) {
    for line in lines {
        out.push_str(line);
    }
    if !lines.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}
