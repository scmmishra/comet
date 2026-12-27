import CoreGraphics
import Foundation
import ImageIO
import Testing
@testable import CometKit

@MainActor
struct ImageTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let desk = "/Users/me/code/desk"

    // An image of random pixels, which compresses badly, so a large one cannot pass as it is.
    private func noise(width: Int, height: Int, type: String = "public.png") throws -> Data {
        var generator = SystemRandomNumberGenerator()
        var pixels = (0..<(width * height * 4)).map { _ in UInt8.random(in: 0...255, using: &generator) }
        let image = try #require(pixels.withUnsafeMutableBytes { buffer in
            CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)?.makeImage()
        })
        let data = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(data, type as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        #expect(CGImageDestinationFinalize(destination))
        return data as Data
    }

    private func size(of attachment: ImageAttachment) throws -> (Int, Int) {
        let data = try #require(Data(base64Encoded: attachment.data))
        let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
        let properties = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        return (properties[kCGImagePropertyPixelWidth] as? Int ?? 0, properties[kCGImagePropertyPixelHeight] as? Int ?? 0)
    }

    @Test func `user items and queued messages carry their images, and drop a type the core does not send`() throws {
        let message = try JSONDecoder().decode(IncomingMessage.self, from: Data("""
        {"type": "session.history", "tabId": "t", "items": [
          {"type": "user", "id": "u", "text": "See this", "images": [
            {"mediaType": "image/png", "data": "iVBORw0KGgo="}, {"mediaType": "image/heic", "data": "AAAA"}
          ]}
        ]}
        """.utf8))
        guard case .sessionHistory(_, let items, _, _, _, _) = message, case .user(_, _, let images, _, _, _, _) = items.first else { Issue.record("Expected a user item"); return }
        #expect(images == [ImageAttachment(mediaType: "image/png", data: "iVBORw0KGgo=")])
        #expect(images[0].measuredBytes == 9)

        let queue = try JSONDecoder().decode(IncomingMessage.self, from: Data("""
        {"type": "queue", "tabId": "t", "held": false, "messages": [
          {"id": "q1", "text": "", "images": [{"mediaType": "image/jpeg", "data": "/9j/"}]}, {"id": "q2", "text": "Then this"}
        ]}
        """.utf8))
        guard case .queue(_, let messages, _) = queue else { Issue.record("Expected a queue"); return }
        #expect(messages.map(\.images.count) == [1, 0])
    }

    @Test func `a small image the core reads goes as it is`() async throws {
        let png = try noise(width: 64, height: 48)
        let result = await ImageFitting.attachments(from: [png], used: 0)
        #expect(result.rejected == 0)
        #expect(result.images.first?.mediaType == "image/png")
        #expect(result.images.first?.data == png.base64EncodedString())
    }

    @Test func `a large image is redrawn as a JPEG no wider than the edge and within the limit`() async throws {
        let png = try noise(width: 3000, height: 2000)
        #expect(png.count > ImageAttachment.maxBytes)
        let result = await ImageFitting.attachments(from: [png], used: 0)
        let image = try #require(result.images.first)
        #expect(image.mediaType == "image/jpeg")
        #expect(image.measuredBytes <= ImageAttachment.maxBytes)
        let (width, height) = try size(of: image)
        #expect(max(width, height) <= ImageFitting.maxEdge)
        #expect(abs(Double(width) / Double(height) - 1.5) < 0.01)
    }

    @Test func `a message's images share its limit, and one that cannot fit is turned away`() async throws {
        let png = try noise(width: 64, height: 48)
        let full = await ImageFitting.attachments(from: [png], used: ImageAttachment.maxMessageBytes)
        #expect(full.images.isEmpty)
        #expect(full.rejected == 1)
        let unreadable = await ImageFitting.attachments(from: [Data("not an image".utf8)], used: 0)
        #expect(unreadable.rejected == 1)
        let tight = await ImageFitting.attachments(from: [try noise(width: 1600, height: 1600)], used: ImageAttachment.maxMessageBytes - 400_000)
        let image = try #require(tight.images.first)
        #expect(image.measuredBytes <= 400_000)
    }

    @Test func `the size check counts base64 as the core does`() {
        #expect(ImageFitting.measuredBytes(ofEncoded: 3) == ImageAttachment(mediaType: "image/png", data: Data(count: 3).base64EncodedString()).measuredBytes)
        #expect(ImageFitting.measuredBytes(ofEncoded: 4) == ImageAttachment(mediaType: "image/png", data: Data(count: 4).base64EncodedString()).measuredBytes)
        #expect(ImageFitting.measuredBytes(ofEncoded: 5) == 6)
    }

    @Test func `the type comes from the bytes`() {
        #expect(ImageFitting.mediaType(of: Data([0xFF, 0xD8, 0xFF, 0xE0])) == "image/jpeg")
        #expect(ImageFitting.mediaType(of: Data("GIF89a".utf8)) == "image/gif")
        #expect(ImageFitting.mediaType(of: Data("RIFF\0\0\0\0WEBPVP8 ".utf8)) == "image/webp")
        #expect(ImageFitting.mediaType(of: Data("hello".utf8)) == nil)
    }

    @Test func `a message image is drawn at the size asked, and kept`() async throws {
        let attachment = ImageAttachment(mediaType: "image/png", data: try noise(width: 800, height: 400).base64EncodedString())
        let images = AttachmentImages()
        let image = try #require(await images.image(attachment, key: "u/0", maxPixel: 200))
        #expect((image.width, image.height) == (200, 100))
        let again = await images.image(attachment, key: "u/0", maxPixel: 200)
        #expect(again === image)
        #expect(await images.image(ImageAttachment(mediaType: "image/png", data: "!!"), key: "bad", maxPixel: 200) == nil)
    }

    private func connected() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: desk, agent: .claude)], active: "t1"))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .queue), agents: [:])))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    @Test func `an image alone is enough to send, and goes with the follow-up the settings pick`() async throws {
        let store = connected()
        #expect(!store.draft(.thread("t1")).hasContent)
        await store.attachImages([try noise(width: 32, height: 32)], to: .thread("t1"))
        #expect(store.draft(.thread("t1")).hasContent)
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        store.sendDraft(tabId: "t1")
        let message = try #require(try sent(store).first)
        #expect(message["type"] as? String == "session.send")
        #expect(message["text"] as? String == "")
        #expect(message["followUp"] as? String == "queue")
        let images = try #require(message["images"] as? [[String: String]])
        #expect(images.first?["mediaType"] == "image/png")
        #expect(store.drafts["t1"] == nil)
    }

    @Test func `a message with no images sends no images key`() throws {
        let store = connected()
        store.sendMessage(tabId: "t1", text: "Hi")
        #expect(try sent(store).first?["images"] == nil)
    }

    @Test func `an image that cannot be added says so through the notice`() async {
        let store = connected()
        await store.attachImages([Data("nope".utf8)], to: .thread("t1"))
        #expect(store.notice?.kind == .error)
        #expect(store.draft(.thread("t1")).images.isEmpty)
    }

    @Test func `a removed image leaves the draft`() async throws {
        let store = connected()
        await store.attachImages([try noise(width: 8, height: 8), try noise(width: 9, height: 9)], to: .thread("t1"))
        let first = try #require(store.draft(.thread("t1")).images.first)
        store.removeImage(first.id, from: .thread("t1"))
        #expect(store.draft(.thread("t1")).images.count == 1)
    }

    @Test func `a new thread's first message carries its images, and one with no text takes the Mac's untitled name`() async throws {
        let store = connected()
        store.handleIncoming(.recent(projects: [desk]))
        store.startNewThread()
        store.sentForTesting = []
        await store.attachImages([try noise(width: 16, height: 16)], to: .newThread)
        #expect(store.canSendNewThread)
        let id = try #require(store.sendNewThread())
        #expect(store.tabs.first { $0.id == id }?.title == "New thread")
        let messages = try sent(store)
        #expect(messages.map { $0["type"] as? String } == ["tabs.save", "session.send"])
        #expect((messages[1]["images"] as? [Any])?.count == 1)
    }
}
