import CometKit
import SwiftUI
#if !targetEnvironment(simulator) && !targetEnvironment(macCatalyst)
@preconcurrency import AVFoundation
#endif

struct QRScannerView: View {
    enum Notice {
        case notComet
        case denied
        case unavailable
    }

    private static let side: CGFloat = 260

    @Environment(\.openURL) private var openURL
    let onScanned: (String) -> Void
    let onManual: () -> Void
    let onClose: () -> Void
    @State var notice: Notice?

    var body: some View {
        ZStack {
            camera
                .ignoresSafeArea()
            VStack(spacing: 34) {
                viewfinder
                message
                    .frame(height: 110, alignment: .top)
            }
            .padding(.bottom, 40)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .overlay(alignment: .topLeading) {
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 19, weight: .medium))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .circle)
            .accessibilityLabel("Close")
            .padding(.leading, 14)
            .padding(.top, 4)
        }
        .overlay(alignment: .bottom) {
            Button("Enter Code Manually", action: onManual)
                .font(.system(size: 15.5, weight: .semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 28)
                .frame(height: 48)
                .glassEffect(.regular.interactive(), in: .capsule)
                .padding(.bottom, 26)
        }
        .environment(\.colorScheme, .dark)
        .statusBarHidden(false)
    }

    @ViewBuilder
    private var camera: some View {
        #if targetEnvironment(simulator) || targetEnvironment(macCatalyst)
        // The simulator and a Mac have no camera to scan with, so they show only the frame around it.
        LinearGradient(colors: [Color(hex: 0x3A3833), Color(hex: 0x16171A), Color(hex: 0x1F2730)], startPoint: .topLeading, endPoint: .bottomTrailing)
        #else
        ZStack {
            Color.black
            CameraPreview(onCode: take, onNotice: { notice = $0 })
        }
        #endif
    }

    private var viewfinder: some View {
        let shape = RoundedRectangle(cornerRadius: 38, style: .continuous)
        return Color.clear
            .frame(width: Self.side, height: Self.side)
            .background {
                Rectangle()
                    .fill(.black.opacity(0.5))
                    .mask {
                        Rectangle()
                            .overlay { shape.frame(width: Self.side, height: Self.side).blendMode(.destinationOut) }
                            .compositingGroup()
                    }
                    .frame(width: 3000, height: 3000)
                    .allowsHitTesting(false)
            }
            .overlay {
                RoundedRectangle(cornerRadius: 40, style: .continuous)
                    .stroke(.white, lineWidth: 4)
                    .padding(-3)
                    .mask { corners }
            }
            .accessibilityHidden(true)
    }

    private var corners: some View {
        VStack {
            HStack { corner; Spacer(); corner }
            Spacer()
            HStack { corner; Spacer(); corner }
        }
        .padding(-6)
    }

    private var corner: some View {
        Rectangle().frame(width: 64, height: 64)
    }

    @ViewBuilder
    private var message: some View {
        VStack(spacing: 18) {
            if let problem {
                Text(problem)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(CometTheme.red.opacity(0.92), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            Text(help)
                .foregroundStyle(.white)
            if notice == .denied {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(CometTheme.accent)
            }
        }
        .font(.system(size: 16, weight: .medium))
        .foregroundStyle(.white)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 28)
    }

    private var problem: String? {
        switch notice {
        case .notComet: "This is not a Comet pairing code"
        case .denied: "Comet can’t use the camera"
        case .unavailable: "There is no camera to scan with"
        case nil: nil
        }
    }

    private var help: String {
        switch notice {
        case .notComet: "Use the code in Comet → Settings → Devices"
        case .denied: "Allow the camera for Comet in Settings, or enter the code manually."
        case .unavailable: "Enter the code from Comet → Settings → Devices manually."
        case nil: "Point at the QR code in\nComet → Settings → Devices"
        }
    }

    private func take(_ code: String) {
        if (try? DeviceCrypto.parsePairingURI(code)) != nil {
            onScanned(code)
        } else {
            notice = .notComet
        }
    }
}

#if !targetEnvironment(simulator) && !targetEnvironment(macCatalyst)
private struct CameraPreview: UIViewRepresentable {
    let onCode: (String) -> Void
    let onNotice: (QRScannerView.Notice) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onCode: onCode, onNotice: onNotice)
    }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.session = context.coordinator.session
        view.previewLayer.videoGravity = .resizeAspectFill
        context.coordinator.previewLayer = view.previewLayer
        context.coordinator.start()
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}

    static func dismantleUIView(_ uiView: PreviewView, coordinator: Coordinator) {
        coordinator.stop()
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    // SAFETY of `@unchecked Sendable`: the session is touched only on `queue`, and the callbacks, the preview layer and
    // the rotation only on the main queue.
    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
        private let onCode: (String) -> Void
        private let onNotice: (QRScannerView.Notice) -> Void
        let session = AVCaptureSession()
        weak var previewLayer: AVCaptureVideoPreviewLayer?
        private let queue = DispatchQueue(label: "dev.comet.ios.qr")
        private var lastCode: String?
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var rotationObservation: NSKeyValueObservation?

        init(onCode: @escaping (String) -> Void, onNotice: @escaping (QRScannerView.Notice) -> Void) {
            self.onCode = onCode
            self.onNotice = onNotice
        }

        func start() {
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                configureSession()
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                    if granted {
                        self?.configureSession()
                    } else {
                        DispatchQueue.main.async { self?.onNotice(.denied) }
                    }
                }
            default:
                DispatchQueue.main.async { [onNotice] in onNotice(.denied) }
            }
        }

        func stop() {
            queue.async { [session] in
                if session.isRunning { session.stopRunning() }
            }
        }

        private func configureSession() {
            queue.async { [weak self] in
                guard let self else { return }
                guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device) else {
                    DispatchQueue.main.async { self.onNotice(.unavailable) }
                    return
                }
                session.beginConfiguration()
                if session.canAddInput(input) { session.addInput(input) }
                let output = AVCaptureMetadataOutput()
                if session.canAddOutput(output) {
                    session.addOutput(output)
                    output.setMetadataObjectsDelegate(self, queue: .main)
                    output.metadataObjectTypes = [.qr]
                }
                session.commitConfiguration()
                session.startRunning()
                DispatchQueue.main.async { self.followRotation(of: device) }
            }
        }

        // The camera's picture is fixed to the sensor. The preview turns it to match how the device is held, or it
        // shows sideways in landscape.
        private func followRotation(of device: AVCaptureDevice) {
            guard let previewLayer else { return }
            let rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: previewLayer)
            self.rotation = rotation
            rotationObservation = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] rotation, _ in
                let angle = rotation.videoRotationAngleForHorizonLevelPreview
                DispatchQueue.main.async {
                    guard let connection = self?.previewLayer?.connection, connection.isVideoRotationAngleSupported(angle) else { return }
                    connection.videoRotationAngle = angle
                }
            }
        }

        // The camera sees the same code many times a second. Each new one is checked once, and scanning goes on.
        func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
            guard let code = (metadataObjects.first as? AVMetadataMachineReadableCodeObject)?.stringValue, code != lastCode else { return }
            lastCode = code
            onCode(code)
        }
    }
}
#endif
