import BeautifulMermaid
import CometKit
import CoreText
import SwiftUI
import UIKit

// A Mermaid block, drawn as its diagram. A block the renderer cannot read shows its source as code.
struct MermaidBlock: View {
    private static let placeholderHeight: CGFloat = 120

    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorTheme) private var colorTheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.displayScale) private var displayScale
    let source: String
    @State private var drawn: MermaidDrawing?

    private var singleNamedSeries: MermaidXYChart.Series? {
        guard let chart = MermaidXYChart.parse(source), chart.series.count == 1,
              let series = chart.series.first, series.name != nil
        else { return nil }
        return series
    }

    var body: some View {
        let key = MermaidDrawings.Key(source: source, theme: colorTheme, dark: scheme == .dark, fontSize: CometType.scaled(MermaidDrawings.fontSize, at: dynamicTypeSize))
        let drawing = MermaidDrawings.shared.drawing(for: key) ?? drawn
        Group {
            if case .failed = drawing {
                // The find knows a diagram only as a picture, so it counts no match in the source.
                CodeBlock(language: "mermaid", code: source)
                    .environment(\.findMarks, FindMarks())
            } else {
                EdgeBlock {
                    CodeBlockHeader(label: "diagram", copying: source)
                } content: {
                    if case .image(let image) = drawing {
                        VStack(spacing: 6) {
                            if let series = singleNamedSeries, let name = series.name {
                                singleSeriesLegend(kind: series.kind, name: name)
                                    .padding(.horizontal, ThreadMetrics.inset)
                            }
                            OverflowFade {
                                Image(uiImage: image)
                                    .accessibilityLabel("Diagram")
                                    .padding(.horizontal, ThreadMetrics.inset)
                                    .padding(.bottom, 12)
                            }
                        }
                    } else {
                        Color.clear.frame(height: Self.placeholderHeight)
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .task(id: key) {
            drawn = await MermaidDrawings.shared.draw(key, scale: displayScale)
        }
    }

    private func singleSeriesLegend(kind: MermaidXYChart.Series.Kind, name: String) -> some View {
        HStack(spacing: 5) {
            if kind == .bar {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(CometTheme.accent.opacity(0.25))
                    .overlay(RoundedRectangle(cornerRadius: 2, style: .continuous).strokeBorder(CometTheme.accent, lineWidth: 1.5))
                    .frame(width: 12, height: 10)
            } else {
                Capsule()
                    .fill(CometTheme.accent)
                    .frame(width: 12, height: 2.5)
            }
            Text(name)
                .cometFont(12)
                .foregroundStyle(CometTheme.fg2)
        }
        .frame(maxWidth: .infinity)
    }
}

enum MermaidDrawing: Sendable {
    case image(UIImage)
    case failed
}

// Kept, so a diagram that scrolls back into the thread shows at once, at the height it had.
@MainActor
final class MermaidDrawings {
    static let shared = MermaidDrawings()
    nonisolated static let fontSize: CGFloat = 13
    private static let kept = 32

    struct Key: Hashable {
        let source: String
        let theme: ColorTheme
        let dark: Bool
        let fontSize: CGFloat
    }

    private var drawings: [Key: MermaidDrawing] = [:]
    private var order: [Key] = []

    func drawing(for key: Key) -> MermaidDrawing? {
        drawings[key]
    }

    func draw(_ key: Key, scale: CGFloat) async -> MermaidDrawing {
        if let kept = drawings[key] { return kept }
        let isChart = MermaidXYChart.parse(key.source) != nil
        let drawing = await Self.render(key.source, theme: Self.theme(key.theme, dark: key.dark, fontSize: key.fontSize, isChart: isChart), scale: scale)
        if drawings.updateValue(drawing, forKey: key) == nil { order.append(key) }
        if order.count > Self.kept { drawings[order.removeFirst()] = nil }
        return drawing
    }

    @concurrent
    private nonisolated static func render(_ source: String, theme: DiagramTheme, scale: CGFloat) async -> MermaidDrawing {
        if let xy = MermaidXYChart.parse(source) {
            return renderXYChart(xy, theme: theme, scale: scale)
        }
        guard let image = try? MermaidRenderer.renderImage(source: source, theme: theme, scale: scale) else { return .failed }
        return .image(image)
    }

    private nonisolated static func renderXYChart(_ xy: MermaidXYChart, theme: DiagramTheme, scale: CGFloat) -> MermaidDrawing {
        guard var graph = try? MermaidParser.parse(xy.sanitizedSource),
              var parsed = graph.payload as? XYChart
        else { return .failed }

        // Restore real categories before layout so horizontal charts place them on the y-axis and size the left margin for them.
        if let categories = xy.xCategories {
            parsed.xAxis.categories = categories
        }
        graph.payload = parsed

        guard var positioned = try? GraphLayout().layout(graph),
              case .xyChart(var chart) = positioned.content
        else { return .failed }

        if !chart.legend.isEmpty {
            for idx in chart.legend.indices where idx < xy.series.count {
                if let name = xy.series[idx].name {
                    chart.legend[idx].label = name
                }
            }
            let font = UIFont.systemFont(ofSize: 12, weight: .regular)
            let swatchAndGap: Double = 17
            let itemGap: Double = 14
            let widths = chart.legend.map { item -> Double in
                let attr = NSAttributedString(string: item.label, attributes: [.font: font])
                let line = CTLineCreateWithAttributedString(attr)
                return Double(CTLineGetBoundsWithOptions(line, .useOpticalBounds).width) + swatchAndGap
            }
            let totalWidth = widths.reduce(0, +) + Double(max(chart.legend.count - 1, 0)) * itemGap
            if totalWidth + 44 > chart.width {
                chart.width = totalWidth + 44
                positioned.width = chart.width
            }
            var x = max(22, (chart.width - totalWidth) / 2)
            for idx in chart.legend.indices {
                chart.legend[idx].x = x
                x += widths[idx] + itemGap
            }
        }
        positioned.content = .xyChart(chart)
        guard let image = MermaidImageRenderer(theme: theme).renderImage(from: positioned, scale: scale) else { return .failed }
        return .image(image)
    }

    // The diagram goes on the code block's own background, in the thread's colors.
    private static func theme(_ theme: ColorTheme, dark: Bool, fontSize: CGFloat, isChart: Bool) -> DiagramTheme {
        let traits = UITraitCollection(colorTheme: theme, dark: dark)
        func color(_ color: Color) -> UIColor { UIColor(color).resolvedColor(with: traits) }
        return DiagramTheme(
            background: color(CometTheme.code),
            foreground: color(CometTheme.fg),
            accent: isChart ? color(CometTheme.accent) : nil,
            font: .systemFont(ofSize: fontSize),
            transparent: true
        )
    }
}
