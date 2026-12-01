//! Standard base64, as images travel to and from the core.

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// What a byte outside the alphabet stands for. Its top bits are set, which no value's are, so it shows in values put
/// together with `|`.
const NONE: u8 = 0xff;
/// What each byte stands for.
const VALUES: [u8; 256] = {
    let mut values = [NONE; 256];
    let mut i = 0;
    while i < ALPHABET.len() {
        values[ALPHABET[i] as usize] = i as u8;
        i += 1;
    }
    values
};

pub fn encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// None when `text` is not base64.
pub fn decode(text: &str) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=').as_bytes();
    let mut out = vec![0; text.len() / 4 * 3];
    let (chunks, rest) = text.as_chunks::<4>();
    let mut seen = 0;
    for (chunk, bytes) in chunks.iter().zip(out.as_chunks_mut::<3>().0) {
        let [a, b, c, d] = chunk.map(|c| VALUES[c as usize]);
        seen |= a | b | c | d;
        *bytes = [a << 2 | b >> 4, b << 4 | c >> 2, c << 6 | d];
    }
    if !rest.is_empty() {
        let mut last = [0; 4];
        for (value, c) in last.iter_mut().zip(rest) {
            *value = VALUES[*c as usize];
        }
        let [a, b, c, _] = last;
        seen |= a | b | c;
        out.extend_from_slice(&[a << 2 | b >> 4, b << 4 | c >> 2][..rest.len() - 1]);
    }
    (usize::from(seen) < ALPHABET.len()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_padding() {
        for words in ["", "f", "fo", "foo", "foob", "fooba", "foobar"] {
            assert_eq!(decode(&encode(words.as_bytes())).unwrap(), words.as_bytes());
        }
        assert_eq!(encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(encode(b"fo"), "Zm8=");
        assert_eq!(decode("not base64!"), None);
        for broken in ["Zm9!", "Zm9vZ!", "!m9v", "Zm9vZm9v é"] {
            assert_eq!(decode(broken), None, "{broken}");
        }
        assert_eq!(decode("Z"), Some(vec![]), "a byte alone says nothing");
    }
}
