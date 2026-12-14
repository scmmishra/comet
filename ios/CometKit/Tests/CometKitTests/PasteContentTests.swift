import Testing
@testable import CometKit

struct PasteContentTests {
    @Test func `text alone goes in as typed`() {
        let paste = PasteContent(items: [["public.utf8-plain-text"]])
        #expect(paste.action == .text)
        #expect(paste.images.isEmpty)
    }

    @Test(arguments: ["public.png", "public.jpeg", "com.compuserve.gif", "org.webmproject.webp"])
    func `an image the core takes keeps its own data`(type: String) {
        let paste = PasteContent(items: [["public.heic", type]])
        #expect(paste.action == .images)
        #expect(paste.images == [PasteContent.Image(item: 0, type: type)])
    }

    @Test func `another image type is read as it is`() {
        #expect(PasteContent(items: [["public.heic", "public.tiff"]]).images == [PasteContent.Image(item: 0, type: "public.heic")])
    }

    @Test func `text and images paste the text and attach every image`() {
        let paste = PasteContent(items: [["public.utf8-plain-text"], ["public.jpeg"], ["public.png"]])
        #expect(paste.action == .textAndImages)
        #expect(paste.images == [PasteContent.Image(item: 1, type: "public.jpeg"), PasteContent.Image(item: 2, type: "public.png")])
    }

    @Test func `a type that is neither text nor an image attaches nothing`() {
        #expect(PasteContent(items: [["public.url"]]).action == .unsupported)
        #expect(PasteContent(items: [["public.url"]]).images.isEmpty)
        #expect(PasteContent(items: []).action == .unsupported)
    }
}
