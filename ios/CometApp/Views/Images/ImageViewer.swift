import CometKit
import SwiftUI

// One message's images, full screen on black in both themes. A swipe moves between them, and a drag down that follows
// the finger closes the viewer.
struct ImageViewer: View {
    // How far a drag must go, or how fast, before letting go closes the viewer.
    private static let closeDistance: CGFloat = 120
    private static let closeSpeed: CGFloat = 900
    private static let fullPixels = 3072
    // The space the top bar and the strip take, with a gap, so the image at rest sits between them.
    private static let topRoom: CGFloat = 60
    private static let stripRoom: CGFloat = 58
    private static let bottomGap: CGFloat = 12

    let gallery: ImageGallery
    let onClose: () -> Void

    @Environment(\.displayScale) private var displayScale
    @State private var index: Int
    @State private var pages: [Int: UIImage] = [:]
    @State private var zoomed = false
    @State private var drag: CGSize = .zero
    @State private var closing = false

    init(gallery: ImageGallery, onClose: @escaping () -> Void) {
        self.gallery = gallery
        self.onClose = onClose
        _index = State(initialValue: gallery.index)
    }

    var body: some View {
        GeometryReader { proxy in
            viewer(safeArea: proxy.safeAreaInsets)
        }
        .presentationBackground(.clear)
        .background { DarkPresentation().frame(width: 0, height: 0) }
        .onChange(of: index) { zoomed = false }
    }

    private func viewer(safeArea: EdgeInsets) -> some View {
        let progress = min(abs(drag.height) / 400, 1)
        let inset = UIEdgeInsets(
            top: safeArea.top + Self.topRoom,
            left: 0,
            bottom: safeArea.bottom + (gallery.images.count > 1 ? Self.stripRoom : Self.bottomGap),
            right: 0
        )
        return ZStack {
            Color.black
                .opacity(1 - progress)
                .ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(gallery.images.indices, id: \.self) { page in
                    ZoomableImage(image: pages[page], inset: inset, zoomed: $zoomed)
                        .ignoresSafeArea()
                        .tag(page)
                        .task { await load(page) }
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
            .offset(drag)
            .scaleEffect(1 - progress * 0.25)
            .simultaneousGesture(closeDrag, isEnabled: !zoomed)
            VStack {
                topBar
                Spacer()
                if gallery.images.count > 1 {
                    strip
                }
            }
            .opacity(drag == .zero ? 1 : 0)
            .animation(.easeOut(duration: 0.15), value: drag == .zero)
        }
    }

    private var topBar: some View {
        HStack {
            GlassCircleButton(systemImage: "xmark", label: "Close", action: close)
            Spacer()
            Text("\(index + 1) of \(gallery.images.count)")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .monospacedDigit()
            Spacer()
            if let image = pages[index] {
                ShareLink(item: Image(uiImage: image), preview: SharePreview("Image", image: Image(uiImage: image))) {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                }
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Share")
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 4)
    }

    private var strip: some View {
        HStack(spacing: 6) {
            ForEach(gallery.images.indices, id: \.self) { page in
                Button {
                    withAnimation(.snappy(duration: 0.25)) { index = page }
                } label: {
                    AttachmentImage(attachment: gallery.images[page], key: gallery.key(page), size: MessageImages.tile)
                        .frame(width: 34, height: 34)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(.white, lineWidth: page == index ? 2 : 0)
                        }
                        .opacity(page == index ? 1 : 0.55)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Image \(page + 1)")
            }
        }
        .padding(.bottom, 12)
    }

    // A drag that starts sideways belongs to the pages. One that starts up or down moves the image with the finger.
    private var closeDrag: some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                guard !closing else { return }
                if drag == .zero && abs(value.translation.width) > abs(value.translation.height) { return }
                drag = CGSize(width: value.translation.width * 0.4, height: value.translation.height)
            }
            .onEnded { value in
                guard drag != .zero else { return }
                if abs(value.translation.height) > Self.closeDistance || abs(value.velocity.height) > Self.closeSpeed {
                    closing = true
                    let direction: CGFloat = value.translation.height < 0 ? -1 : 1
                    withAnimation(.easeOut(duration: 0.2)) {
                        drag = CGSize(width: drag.width, height: direction * 1000)
                    } completion: {
                        onClose()
                    }
                } else {
                    withAnimation(.spring(duration: 0.3, bounce: 0.2)) { drag = .zero }
                }
            }
    }

    private func close() {
        closing = true
        withAnimation(.easeOut(duration: 0.2)) {
            drag = CGSize(width: 0, height: 1000)
        } completion: {
            onClose()
        }
    }

    private func load(_ page: Int) async {
        guard pages[page] == nil,
              let image = await AttachmentImages.shared.image(gallery.images[page], key: gallery.key(page), maxPixel: Self.fullPixels)
        else { return }
        pages[page] = UIImage(cgImage: image, scale: displayScale, orientation: .up)
    }
}
