
pub const PTY_OUTPUT: u8 = 1;
pub const PTY_INPUT: u8 = 2;
pub const PTY_TAKEN: u8 = 3;
pub const PTY_REPLAY: u8 = 4;

fn encode(kind: u8, id: &str, payload: &[u8]) -> Vec<u8> {
    let id_bytes = id.as_bytes();
    assert!(!id_bytes.is_empty() && id_bytes.len() <= u8::MAX as usize, "invalid terminal id length: {}", id_bytes.len());
    let mut frame = Vec::with_capacity(2 + id_bytes.len() + payload.len());
    frame.push(kind);
    frame.push(id_bytes.len() as u8);
    frame.extend_from_slice(id_bytes);
    frame.extend_from_slice(payload);
    frame
}

pub fn encode_input(id: &str, data: &[u8]) -> Vec<u8> {
    encode(PTY_INPUT, id, data)
}

pub fn encode_taken(id: &str, bytes: u32) -> Vec<u8> {
    encode(PTY_TAKEN, id, &bytes.to_be_bytes())
}

pub fn decode_output(frame: &[u8]) -> Result<(String, Vec<u8>, bool), String> {
    if frame.len() < 2 {
        return Err(format!("truncated PTY frame ({} bytes)", frame.len()));
    }
    let replay = match frame[0] {
        PTY_OUTPUT => false,
        PTY_REPLAY => true,
        kind => return Err(format!("unexpected binary PTY frame kind {kind}")),
    };
    let id_len = frame[1] as usize;
    if id_len == 0 || 2 + id_len > frame.len() {
        return Err(format!("invalid terminal id length {id_len}"));
    }
    let id = std::str::from_utf8(&frame[2..2 + id_len]).map_err(|e| format!("invalid terminal id utf8: {e}"))?.to_owned();
    Ok((id, frame[2 + id_len..].to_vec(), replay))
}

#[cfg(test)]
pub fn decode_client_for_test(frame: &[u8]) -> serde_json::Value {
    assert!(frame.len() >= 2, "truncated client PTY frame");
    let kind = frame[0];
    let id_len = frame[1] as usize;
    let id = std::str::from_utf8(&frame[2..2 + id_len]).unwrap();
    let payload = &frame[2 + id_len..];
    match kind {
        PTY_INPUT => serde_json::json!({
            "type": "terminal.input",
            "id": id,
            "data": String::from_utf8_lossy(payload),
        }),
        PTY_TAKEN => serde_json::json!({
            "type": "terminal.taken",
            "id": id,
            "bytes": u32::from_be_bytes(payload.try_into().unwrap()),
        }),
        other => panic!("unexpected client PTY frame kind {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_output_input_and_taken_frames() {
        let mut out = vec![PTY_OUTPUT, 6];
        out.extend_from_slice(b"term-1");
        out.extend_from_slice(b"\x1b[31mhi");
        assert_eq!(decode_output(&out).unwrap(), ("term-1".to_owned(), b"\x1b[31mhi".to_vec(), false));
        out[0] = PTY_REPLAY;
        assert_eq!(decode_output(&out).unwrap(), ("term-1".to_owned(), b"\x1b[31mhi".to_vec(), true));

        let input = encode_input("t", b"ls\r");
        assert_eq!(decode_client_for_test(&input), serde_json::json!({ "type": "terminal.input", "id": "t", "data": "ls\r" }));

        let taken = encode_taken("t", 32768);
        assert_eq!(decode_client_for_test(&taken), serde_json::json!({ "type": "terminal.taken", "id": "t", "bytes": 32768 }));
    }

    #[test]
    fn rejects_invalid_output_frames() {
        assert!(decode_output(&[]).is_err());
        assert!(decode_output(&[PTY_INPUT, 1, b't']).is_err());
        assert!(decode_output(&[PTY_OUTPUT, 5, b't']).is_err());
    }
}
