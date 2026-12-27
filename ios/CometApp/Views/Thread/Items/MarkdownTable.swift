import SwiftUI

struct MarkdownTable: View {
    let header: [AttributedString]
    let rows: [[AttributedString]]

    var body: some View {
        EdgeBlock {
            EmptyView()
        } content: {
            // A table that fits stretches its first column to the full width. A wider one scrolls sideways.
            ViewThatFits(in: .horizontal) {
                grid(stretch: true)
                OverflowFade { grid(stretch: false) }
            }
        }
        .padding(.vertical, 2)
    }

    private func grid(stretch: Bool) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 24, verticalSpacing: 0) {
            GridRow {
                ForEach(header.indices, id: \.self) { column in
                    FindableText(header[column])
                        .findPlace(0, column)
                        .cometFont(12, weight: .semibold)
                        .foregroundStyle(CometTheme.fg2)
                        .lineLimit(1)
                        .frame(maxWidth: stretch && column == 0 ? .infinity : nil, alignment: .leading)
                        .gridColumnAlignment(column == header.count - 1 ? .trailing : .leading)
                }
            }
            .padding(.vertical, 8)
            ForEach(rows.indices, id: \.self) { row in
                Hairline().gridCellUnsizedAxes(.horizontal)
                GridRow {
                    ForEach(rows[row].indices, id: \.self) { column in
                        FindableText(rows[row][column])
                            .findPlace(row + 1, column)
                            .cometFont(14)
                            .monospacedDigit()
                            .foregroundStyle(CometTheme.fg)
                            .lineLimit(1)
                    }
                }
                .padding(.vertical, 8)
            }
        }
        .padding(.horizontal, ThreadMetrics.inset)
    }
}
