import UniformTypeIdentifiers

// What a paste into the composer does, read from the types each pasteboard item holds. Text goes in as typed text, so
// the draft's rules colour a pasted mention or command. Each image is attached. An image keeps its own data when the
// core takes its type. Another image type goes as it is, and the attach redraws it as a JPEG.
public struct PasteContent: Sendable, Equatable {
    public enum Action: Sendable, Equatable {
        case text
        case images
        case textAndImages
        // Neither text nor an image, such as a link. The field pastes it as it did before images.
        case unsupported
    }

    // The pasteboard item that holds an image, and the type to read it as.
    public struct Image: Sendable, Equatable {
        public let item: Int
        public let type: String
    }

    // The image types the core takes, as `ImageFitting.mediaType` reads them.
    static let originalTypes = Set([UTType.png, .jpeg, .gif, .webP].map(\.identifier))

    public let action: Action
    public let images: [Image]

    public init(items: [[String]]) {
        images = items.enumerated().compactMap { item, types in
            let type = types.first(where: Self.originalTypes.contains) ?? types.first { UTType($0)?.conforms(to: .image) == true }
            return type.map { Image(item: item, type: $0) }
        }
        let text = items.joined().contains { UTType($0)?.conforms(to: .text) == true }
        action = switch (text, images.isEmpty) {
        case (true, true): .text
        case (false, false): .images
        case (true, false): .textAndImages
        case (false, true): .unsupported
        }
    }
}
