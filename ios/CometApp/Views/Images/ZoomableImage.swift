import CometKit
import SwiftUI
import UIKit

// SwiftUI has no zooming scroll view, and a pinch, a pan and a double tap must feel like Photos. So each page of the
// viewer wraps UIScrollView. While the image is zoomed, its own pan takes the drag from the pages and from the drag
// that closes the viewer.
struct ZoomableImage: UIViewRepresentable {
    private static let maxZoom: CGFloat = 4
    private static let doubleTapZoom: CGFloat = 2.5

    let image: UIImage?
    // Room for the viewer's controls. The image fits inside it at zoom 1, and pans under the controls once zoomed.
    let inset: UIEdgeInsets
    @Binding var zoomed: Bool

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> PageScrollView {
        let scroll = PageScrollView()
        scroll.onLayout = { [weak scroll, coordinator = context.coordinator] in
            if let scroll { coordinator.layout(scroll) }
        }
        scroll.delegate = context.coordinator
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = Self.maxZoom
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.backgroundColor = .clear
        let view = context.coordinator.imageView
        view.contentMode = .scaleAspectFit
        view.isUserInteractionEnabled = true
        scroll.addSubview(view)
        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(doubleTap)
        return scroll
    }

    func updateUIView(_ scroll: PageScrollView, context: Context) {
        context.coordinator.parent = self
        if context.coordinator.imageView.image !== image {
            context.coordinator.imageView.image = image
            scroll.setZoomScale(1, animated: false)
        }
        context.coordinator.layout(scroll)
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        var parent: ZoomableImage
        let imageView = UIImageView()

        init(_ parent: ZoomableImage) {
            self.parent = parent
        }

        // At zoom 1 the image view fills the page inside the inset, and draws the image fitted in it.
        func layout(_ scroll: UIScrollView) {
            let inset = parent.inset
            let size = scroll.bounds.inset(by: inset).size
            guard scroll.zoomScale == 1, size.width > 0, size.height > 0,
                  imageView.frame.size != size || scroll.contentInset != inset
            else { return }
            scroll.contentInset = inset
            imageView.frame = CGRect(origin: .zero, size: size)
            scroll.contentSize = size
            scroll.contentOffset = CGPoint(x: -inset.left, y: -inset.top)
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

        func scrollViewDidZoom(_ scroll: UIScrollView) {
            let zoomed = scroll.zoomScale > 1.01
            if parent.zoomed != zoomed { parent.zoomed = zoomed }
        }

        @objc func doubleTapped(_ tap: UITapGestureRecognizer) {
            guard let scroll = tap.view as? UIScrollView else { return }
            if scroll.zoomScale > 1 {
                scroll.setZoomScale(1, animated: true)
            } else {
                let point = tap.location(in: imageView)
                let size = CGSize(width: scroll.bounds.width / ZoomableImage.doubleTapZoom, height: scroll.bounds.height / ZoomableImage.doubleTapZoom)
                scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
            }
        }
    }
}

final class PageScrollView: UIScrollView {
    var onLayout: (() -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}
