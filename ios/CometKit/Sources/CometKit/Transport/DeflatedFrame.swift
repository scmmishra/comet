import Compression
import Foundation

// A binary frame that holds JSON as raw deflate. The first byte is its kind, and the next four are the size of the JSON,
// high byte first (`protocol/src/deflated-frame.ts`).
struct DeflatedFrame {
    private static let kind: UInt8 = 5
    private static let headerBytes = 5

    // What the frame says. Only `json()` checks it.
    let size: Int
    private let deflated: Data

    // Nil for a binary frame of another kind, such as a terminal's output.
    init?(_ data: Data) {
        guard data.first == Self.kind else { return nil }
        size = data.dropFirst().prefix(4).reduce(0) { $0 << 8 | Int($1) }
        deflated = data.dropFirst(Self.headerBytes)
    }

    enum Inflated: Equatable {
        case whole(Data)
        // A connection that drops inside a frame hands over the part that came, and does not say so.
        case cut
        case damaged
    }

    // It makes room for one byte more than `size`, so a longer result shows too.
    func json() -> Inflated {
        guard !deflated.isEmpty else { return .cut }
        let (json, status) = inflated(atMost: size + 1)
        if status == COMPRESSION_STATUS_END { return json.count == size ? .whole(json) : .damaged }
        return status == COMPRESSION_STATUS_OK && json.count <= size ? .cut : .damaged
    }

    func head(_ bytes: Int) -> Data { deflated.isEmpty ? Data() : inflated(atMost: bytes).0 }

    private func inflated(atMost limit: Int) -> (Data, compression_status) {
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { return (Data(), COMPRESSION_STATUS_ERROR) }
        defer { compression_stream_destroy(stream) }
        var out = Data(count: limit), status = COMPRESSION_STATUS_OK
        out.withUnsafeMutableBytes { into in
            deflated.withUnsafeBytes { from in
                stream.pointee.dst_ptr = into.bindMemory(to: UInt8.self).baseAddress!
                stream.pointee.dst_size = limit
                stream.pointee.src_ptr = from.bindMemory(to: UInt8.self).baseAddress!
                stream.pointee.src_size = from.count
                // One call may stop before the end of a large frame. Without the finalize flag, a stream that needs more
                // input is no error, and the call then moves nothing.
                var left = (src: -1, dst: -1)
                while status == COMPRESSION_STATUS_OK, left != (stream.pointee.src_size, stream.pointee.dst_size) {
                    left = (stream.pointee.src_size, stream.pointee.dst_size)
                    status = compression_stream_process(stream, 0)
                }
            }
        }
        out.count = limit - stream.pointee.dst_size
        return (out, status)
    }
}
