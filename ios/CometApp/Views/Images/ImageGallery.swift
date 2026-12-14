import CometKit

// The images of one message, opened at one of them. The message's id keys their decoded images.
struct ImageGallery: Identifiable {
    let id: String
    let images: [ImageAttachment]
    var index: Int

    func key(_ index: Int) -> String { "\(id)/\(index)" }
}
