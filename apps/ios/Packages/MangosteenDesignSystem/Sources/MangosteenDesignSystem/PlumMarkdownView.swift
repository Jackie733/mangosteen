import Foundation
import Markdown
import SwiftUI

/// Block-level model extracted from Apple's official `swift-markdown` AST (`Markdown.Document`).
public enum PlumMarkdownBlock: Identifiable, Sendable, Equatable {
    case heading(id: Int, level: Int, content: AttributedString)
    case paragraph(id: Int, content: AttributedString)
    case codeBlock(id: Int, language: String?, code: String)
    case unorderedList(id: Int, items: [ListItem])
    case orderedList(id: Int, startIndex: Int, items: [ListItem])
    case blockQuote(id: Int, content: AttributedString)
    case table(id: Int, headers: [AttributedString], rows: [[AttributedString]])
    case thematicBreak(id: Int)

    public struct ListItem: Identifiable, Sendable, Equatable {
        public let id: Int
        public let checkbox: Bool?
        public let content: AttributedString

        public init(id: Int, checkbox: Bool?, content: AttributedString) {
            self.id = id
            self.checkbox = checkbox
            self.content = content
        }
    }

    public var id: Int {
        switch self {
        case .heading(let id, _, _),
             .paragraph(let id, _),
             .codeBlock(let id, _, _),
             .unorderedList(let id, _),
             .orderedList(let id, _, _),
             .blockQuote(let id, _),
             .table(let id, _, _),
             .thematicBreak(let id):
            return id
        }
    }
}

/// Converts Apple `swift-markdown` AST nodes into strongly-typed blocks + rich `AttributedString` runs.
public enum PlumMarkdownParser {
    public static func parse(_ raw: String) -> [PlumMarkdownBlock] {
        let normalized = closeDanglingFenceIfNeeded(raw)
        let document = Markdown.Document(parsing: normalized, options: [.parseBlockDirectives, .parseMinimalDoxygen])
        var builder = BlockBuilder()
        builder.visitDocument(document)
        return builder.blocks
    }

    /// Prevents flicker during 60Hz token streaming when an assistant is midway through typing a fenced code block.
    private static func closeDanglingFenceIfNeeded(_ raw: String) -> String {
        let fenceCount = raw
            .split(separator: "\n", omittingEmptySubsequences: false)
            .filter { $0.trimmingCharacters(in: .whitespaces).hasPrefix("```") }
            .count
        if fenceCount % 2 == 1 {
            return raw + "\n```"
        }
        return raw
    }

    private struct BlockBuilder {
        var blocks: [PlumMarkdownBlock] = []
        private var nextId = 0

        private mutating func makeId() -> Int {
            nextId += 1
            return nextId
        }

        mutating func visitDocument(_ document: Markdown.Document) {
            for child in document.children {
                visitBlock(child)
            }
        }

        private mutating func visitBlock(_ markup: any Markup) {
            switch markup {
            case let heading as Heading:
                let content = renderInlineChildren(heading.children, baseFont: headingFont(heading.level))
                blocks.append(.heading(id: makeId(), level: heading.level, content: content))

            case let paragraph as Paragraph:
                let content = renderInlineChildren(paragraph.children)
                if !content.characters.isEmpty {
                    blocks.append(.paragraph(id: makeId(), content: content))
                }

            case let codeBlock as CodeBlock:
                let trimmed = codeBlock.code.hasSuffix("\n") ? String(codeBlock.code.dropLast()) : codeBlock.code
                blocks.append(.codeBlock(id: makeId(), language: codeBlock.language, code: trimmed))

            case let list as UnorderedList:
                let items = extractListItems(list.listItems)
                if !items.isEmpty {
                    blocks.append(.unorderedList(id: makeId(), items: items))
                }

            case let list as OrderedList:
                let items = extractListItems(list.listItems)
                if !items.isEmpty {
                    blocks.append(.orderedList(id: makeId(), startIndex: Int(list.startIndex), items: items))
                }

            case let quote as BlockQuote:
                var combined = AttributedString()
                for (idx, child) in quote.children.enumerated() {
                    if idx > 0 { combined.append(AttributedString("\n")) }
                    combined.append(flattenMarkup(child))
                }
                if !combined.characters.isEmpty {
                    blocks.append(.blockQuote(id: makeId(), content: combined))
                }

            case let table as Markdown.Table:
                var headers: [AttributedString] = []
                for cell in table.head.cells {
                    headers.append(renderInlineChildren(cell.children))
                }
                var rows: [[AttributedString]] = []
                for row in table.body.rows {
                    var renderedRow: [AttributedString] = []
                    for cell in row.cells {
                        renderedRow.append(renderInlineChildren(cell.children))
                    }
                    rows.append(renderedRow)
                }
                blocks.append(.table(id: makeId(), headers: headers, rows: rows))

            case is ThematicBreak:
                blocks.append(.thematicBreak(id: makeId()))

            default:
                let fallback = flattenMarkup(markup)
                if !fallback.characters.isEmpty {
                    blocks.append(.paragraph(id: makeId(), content: fallback))
                }
            }
        }

        private mutating func extractListItems(_ sequence: LazyMapSequence<MarkupChildren, Markdown.ListItem>) -> [PlumMarkdownBlock.ListItem] {
            var items: [PlumMarkdownBlock.ListItem] = []
            for item in sequence {
                var content = AttributedString()
                for (idx, child) in item.children.enumerated() {
                    if idx > 0 { content.append(AttributedString("\n")) }
                    content.append(flattenMarkup(child))
                }
                let check: Bool? = switch item.checkbox {
                case .checked: true
                case .unchecked: false
                case nil: nil
                }
                items.append(PlumMarkdownBlock.ListItem(id: makeId(), checkbox: check, content: content))
            }
            return items
        }

        private func flattenMarkup(_ markup: any Markup) -> AttributedString {
            switch markup {
            case let paragraph as Paragraph:
                return renderInlineChildren(paragraph.children)
            case let heading as Heading:
                return renderInlineChildren(heading.children, baseFont: headingFont(heading.level))
            case let list as UnorderedList:
                var out = AttributedString()
                for (idx, item) in list.listItems.enumerated() {
                    if idx > 0 { out.append(AttributedString("\n")) }
                    out.append(AttributedString("• "))
                    for child in item.children { out.append(flattenMarkup(child)) }
                }
                return out
            case let list as OrderedList:
                var out = AttributedString()
                for (idx, item) in list.listItems.enumerated() {
                    if idx > 0 { out.append(AttributedString("\n")) }
                    out.append(AttributedString("\(Int(list.startIndex) + idx). "))
                    for child in item.children { out.append(flattenMarkup(child)) }
                }
                return out
            default:
                return renderInlineChildren(markup.children)
            }
        }

        private func renderInlineChildren(_ children: MarkupChildren, baseFont: Font? = nil) -> AttributedString {
            var out = AttributedString()
            for child in children {
                out.append(renderInline(child, baseFont: baseFont))
            }
            return out
        }

        private func renderInline(_ node: any Markup, baseFont: Font? = nil) -> AttributedString {
            switch node {
            case let text as Markdown.Text:
                var s = AttributedString(text.string)
                if let baseFont { s.font = baseFont }
                return s

            case let strong as Strong:
                var inner = renderInlineChildren(strong.children, baseFont: baseFont)
                inner.inlinePresentationIntent = .stronglyEmphasized
                return inner

            case let emphasis as Emphasis:
                var inner = renderInlineChildren(emphasis.children, baseFont: baseFont)
                inner.inlinePresentationIntent = .emphasized
                return inner

            case let strike as Strikethrough:
                var inner = renderInlineChildren(strike.children, baseFont: baseFont)
                inner.strikethroughStyle = .single
                return inner

            case let code as InlineCode:
                var s = AttributedString(" \(code.code) ")
                s.font = .system(.footnote, design: .monospaced)
                s.backgroundColor = PlumColors.surfaceSunken
                s.foregroundColor = PlumColors.textPrimary
                return s

            case let link as Markdown.Link:
                var inner = renderInlineChildren(link.children, baseFont: baseFont)
                if let dest = link.destination, let url = URL(string: dest) {
                    inner.link = url
                }
                inner.foregroundColor = PlumColors.brand
                return inner

            case is SoftBreak:
                return AttributedString(" ")

            case is LineBreak:
                return AttributedString("\n")

            case let img as Markdown.Image:
                var s = AttributedString(img.plainText.isEmpty ? "[图片]" : "[\(img.plainText)]")
                s.foregroundColor = PlumColors.textSecondary
                return s

            default:
                return renderInlineChildren(node.children, baseFont: baseFont)
            }
        }

        private func headingFont(_ level: Int) -> Font {
            switch level {
            case 1: return .title3.weight(.bold)
            case 2: return .headline.weight(.semibold)
            default: return .subheadline.weight(.semibold)
            }
        }
    }
}

/// Editorial Markdown document renderer powered by Apple's official `swift-markdown`.
public struct PlumMarkdownView: View {
    public let markdown: String
    public var compact: Bool

    public init(_ markdown: String, compact: Bool = false) {
        self.markdown = markdown
        self.compact = compact
    }

    public var body: some View {
        let blocks = PlumMarkdownParser.parse(markdown)
        VStack(alignment: .leading, spacing: compact ? 8 : 13) {
            ForEach(blocks) { block in
                blockView(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: PlumMarkdownBlock) -> some View {
        switch block {
        case .heading(_, let level, let content):
            Text(content)
                .foregroundStyle(PlumColors.textPrimary)
                .padding(.top, level == 1 ? 6 : 3)
                .textSelection(.enabled)

        case .paragraph(_, let content):
            Text(content)
                .font(compact ? .subheadline : .body)
                .foregroundStyle(PlumColors.textPrimary)
                .lineSpacing(compact ? 3 : 5)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)

        case .codeBlock(_, let language, let code):
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text((language?.isEmpty == false ? language : nil) ?? "code")
                        .font(.caption2.monospaced().weight(.medium))
                        .foregroundStyle(PlumColors.textSecondary)
                    Spacer()
                    PlumCopyIconButton(text: code)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(PlumColors.surfaceSunken)

                Divider().overlay(PlumColors.hairline)

                ScrollView(.horizontal, showsIndicators: false) {
                    Text(PlumSyntaxHighlighter.highlight(code, language: language))
                        .font(.system(size: 12.5, design: .monospaced))
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(12)
                }
                .background(PlumColors.surfaceSunken)
            }
            .clipShape(RoundedRectangle(cornerRadius: PlumRadius.codeBlock, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: PlumRadius.codeBlock, style: .continuous)
                    .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
            )

        case .unorderedList(_, let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        if let checked = item.checkbox {
                            Image(systemName: checked ? "checkmark.square.fill" : "square")
                                .font(.caption)
                                .foregroundStyle(checked ? PlumColors.success.raw : PlumColors.textTertiary)
                        } else {
                            Text("•")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(PlumColors.textTertiary)
                        }
                        Text(item.content)
                            .font(compact ? .subheadline : .body)
                            .foregroundStyle(PlumColors.textPrimary)
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

        case .orderedList(_, let startIndex, let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(startIndex + idx).")
                            .font(.subheadline.monospacedDigit().weight(.medium))
                            .foregroundStyle(PlumColors.textSecondary)
                            .frame(minWidth: 18, alignment: .trailing)
                        Text(item.content)
                            .font(compact ? .subheadline : .body)
                            .foregroundStyle(PlumColors.textPrimary)
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

        case .blockQuote(_, let content):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(PlumColors.brand.opacity(0.65))
                    .frame(width: 3)
                Text(content)
                    .font(.subheadline)
                    .foregroundStyle(PlumColors.textSecondary)
                    .lineSpacing(3.5)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 2)

        case .table(_, let headers, let rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                    if !headers.isEmpty {
                        GridRow {
                            ForEach(Array(headers.enumerated()), id: \.offset) { _, cell in
                                Text(cell)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PlumColors.textPrimary)
                                    .frame(minWidth: 80, alignment: .leading)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                            }
                        }
                        .background(PlumColors.surfaceSunken)
                    }
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        Divider()
                            .overlay(PlumColors.hairline)
                            .gridCellUnsizedAxes(.horizontal)
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(cell)
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textPrimary)
                                    .frame(minWidth: 80, alignment: .leading)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 7)
                            }
                        }
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
                )
            }

        case .thematicBreak:
            Divider()
                .overlay(PlumColors.hairline)
                .padding(.vertical, 4)
        }
    }
}
