import MangosteenDesignSystem
import MangosteenProtocol
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Unified Composer Attachment (Images + Arbitrary Files)

struct ComposerAttachment: Identifiable, Equatable {
    static let maxSingleFileBytes = 15 * 1024 * 1024 // 15 MB guard per file

    let id = UUID()
    let name: String
    let data: Data
    let thumbnail: UIImage?

    var isImage: Bool { thumbnail != nil }
    var byteCount: Int { data.count }

    var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(byteCount), countStyle: .file)
    }

    var fileSymbolName: String {
        let ext = (name as NSString).pathExtension.lowercased()
        switch ext {
        case "pdf":
            return "doc.richtext"
        case "swift", "rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "kt", "c", "cpp", "h", "hpp", "sh", "zsh", "sql", "html", "css", "yml", "yaml", "toml", "xml", "json":
            return "chevron.left.forwardslash.chevron.right"
        case "md", "txt", "log", "csv":
            return "doc.text"
        case "zip", "tar", "gz", "7z", "rar":
            return "doc.zipper"
        case "png", "jpg", "jpeg", "webp", "heic", "gif":
            return "photo"
        default:
            return "doc.fill"
        }
    }

    static func == (lhs: ComposerAttachment, rhs: ComposerAttachment) -> Bool {
        lhs.id == rhs.id
    }

    static func fromPhotoItem(_ item: PhotosPickerItem, index: Int) async -> ComposerAttachment? {
        guard let raw = try? await item.loadTransferable(type: Data.self),
              let img = UIImage(data: raw),
              let jpeg = img.jpegData(compressionQuality: 0.8) else {
            return nil
        }
        return ComposerAttachment(name: "photo-\(index + 1).jpg", data: jpeg, thumbnail: img)
    }

    static func fromSecurityScopedURL(_ url: URL) throws -> ComposerAttachment {
        let accessed = url.startAccessingSecurityScopedResource()
        defer {
            if accessed { url.stopAccessingSecurityScopedResource() }
        }
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .nameKey])
        if let size = values.fileSize, size > maxSingleFileBytes {
            throw NSError(
                domain: "MangosteenAttachment",
                code: 413,
                userInfo: [NSLocalizedDescriptionKey: "文件「\(url.lastPathComponent)」超过 15 MB 上限"]
            )
        }
        let data = try Data(contentsOf: url)
        if data.count > maxSingleFileBytes {
            throw NSError(
                domain: "MangosteenAttachment",
                code: 413,
                userInfo: [NSLocalizedDescriptionKey: "文件「\(url.lastPathComponent)」超过 15 MB 上限"]
            )
        }
        let fileName = values.name ?? url.lastPathComponent
        let thumb = UIImage(data: data)
        return ComposerAttachment(
            name: fileName.isEmpty ? "attachment.bin" : fileName,
            data: data,
            thumbnail: thumb
        )
    }
}

/// Compact horizontal attachment strip (rounded thumbnails for photos + clean file chips).
struct ComposerAttachmentsStrip: View {
    let attachments: [ComposerAttachment]
    var onRemove: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { item in
                    if let thumb = item.thumbnail {
                        ZStack(alignment: .topTrailing) {
                            Image(uiImage: thumb)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 54, height: 54)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
                                )
                            removeBadge { onRemove(item.id) }
                                .offset(x: 4, y: -4)
                        }
                        .padding(.top, 4)
                        .padding(.trailing, 4)
                    } else {
                        HStack(spacing: 8) {
                            Image(systemName: item.fileSymbolName)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PlumColors.brand)
                                .frame(width: 30, height: 30)
                                .background(PlumColors.brandSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

                            VStack(alignment: .leading, spacing: 1) {
                                Text(item.name)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PlumColors.textPrimary)
                                    .lineLimit(1)
                                    .frame(maxWidth: 132, alignment: .leading)
                                Text(item.formattedSize)
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.textTertiary)
                            }

                            Button {
                                PlumHaptics.light()
                                onRemove(item.id)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.footnote)
                                    .foregroundStyle(PlumColors.textTertiary)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
                        )
                        .padding(.top, 4)
                    }
                }
            }
        }
    }

    private func removeBadge(action: @escaping () -> Void) -> some View {
        Button {
            PlumHaptics.light()
            action()
        } label: {
            Image(systemName: "xmark.circle.fill")
                .font(.caption)
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, Color.black.opacity(0.75))
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Pure Attachment "+" Menu (Strictly Photos & Files Only)

struct ComposerAttachmentMenuButton: View {
    var onPickPhotos: () -> Void
    var onPickFiles: () -> Void

    var body: some View {
        Menu {
            Button {
                onPickPhotos()
            } label: {
                Label("照片图库", systemImage: "photo.on.rectangle")
            }
            Button {
                onPickFiles()
            } label: {
                Label("选择文件", systemImage: "doc")
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(PlumColors.textPrimary)
                .frame(width: 34, height: 34)
                .contentShape(Circle())
        }
        .accessibilityLabel("添加图片或文件")
    }
}

// MARK: - Slash `/` & `@` File Mention Parsing + Floating Popovers

struct ComposerSlashCommand: Identifiable, Equatable {
    let id: String
    let command: String
    let title: String
    let subtitle: String
    let icon: String

    static let chatCommands: [ComposerSlashCommand] = [
        ComposerSlashCommand(id: "plan", command: "/plan", title: "方案模式", subtitle: "只读调研源码并输出实施计划", icon: "doc.text"),
        ComposerSlashCommand(id: "ask", command: "/ask", title: "专家会诊", subtitle: "调用异构模型只读会诊，不改代码", icon: "stethoscope"),
        ComposerSlashCommand(id: "review", command: "/review", title: "模型审查", subtitle: "触发异构模型审查当前改动", icon: "sparkles"),
        ComposerSlashCommand(id: "check", command: "/check", title: "运行检查", subtitle: "在电脑沙箱执行项目检查命令", icon: "checkmark.shield"),
        ComposerSlashCommand(id: "compact", command: "/compact", title: "压缩上下文", subtitle: "总结当前会话释放上下文空间", icon: "arrow.down.right.and.arrow.up.left"),
    ]

    static let quickComposeCommands: [ComposerSlashCommand] = [
        ComposerSlashCommand(id: "plan", command: "/plan", title: "方案模式", subtitle: "只读调研源码并输出实施计划", icon: "doc.text"),
    ]
}

enum ComposerTriggerParser {
    /// Extracts the active slash command filter when text starts with `/` or fullwidth `／`.
    static func slashFilter(in text: String) -> String? {
        let trimmedStart = text.drop(while: { $0 == " " || $0 == "\t" })
        guard let first = trimmedStart.first, first == "/" || first == "／" else { return nil }
        let rest = trimmedStart.dropFirst()
        if rest.contains(where: { $0.isWhitespace || $0.isNewline }) { return nil }
        return String(rest).lowercased()
    }

    /// Extracts the active `@` file mention query, supporting both ASCII `@` and fullwidth `＠`
    /// as well as CJK characters immediately preceding `@` (e.g. `查看@lib`).
    static func atMentionQuery(in text: String) -> String? {
        guard let idx = lastAtTriggerIndex(in: text) else { return nil }
        let after = text[text.index(after: idx)...]
        if after.contains(where: { $0.isWhitespace || $0.isNewline }) { return nil }
        if idx > text.startIndex {
            let prev = text[text.index(before: idx)]
            if prev.isASCII && (prev.isLetter || prev.isNumber || prev == "." || prev == "_" || prev == "-") {
                return nil
            }
        }
        return String(after)
    }

    /// Replaces the trailing `@query` or `＠query` token with `@<path> `.
    static func replaceAtMention(in text: String, with path: String) -> String {
        guard let idx = lastAtTriggerIndex(in: text) else { return text }
        var updated = text
        updated.replaceSubrange(idx..<updated.endIndex, with: "@\(path) ")
        return updated
    }

    private static func lastAtTriggerIndex(in text: String) -> String.Index? {
        text.lastIndex(where: { $0 == "@" || $0 == "＠" })
    }
}

struct ComposerSlashPopover: View {
    let commands: [ComposerSlashCommand]
    let filter: String
    var onSelect: (ComposerSlashCommand) -> Void

    private var matches: [ComposerSlashCommand] {
        commands.filter {
            filter.isEmpty
                || $0.id.localizedCaseInsensitiveContains(filter)
                || $0.title.localizedCaseInsensitiveContains(filter)
        }
    }

    var body: some View {
        if !matches.isEmpty {
            VStack(spacing: 0) {
                ForEach(Array(matches.enumerated()), id: \.element.id) { idx, item in
                    Button {
                        PlumHaptics.selection()
                        onSelect(item)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: item.icon)
                                .font(.subheadline)
                                .foregroundStyle(PlumColors.brand)
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 1) {
                                HStack(spacing: 6) {
                                    Text(item.command)
                                        .font(.footnote.monospaced().weight(.semibold))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Text(item.title)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(PlumColors.textSecondary)
                                }
                                Text(item.subtitle)
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.textTertiary)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if idx < matches.count - 1 {
                        Divider().overlay(PlumColors.hairline).padding(.leading, 46)
                    }
                }
            }
            .background(PlumColors.surfaceFloating, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
            )
            .shadow(color: .black.opacity(0.18), radius: 14, y: 2)
        }
    }
}

struct ComposerFileMentionPopover: View {
    let files: [String]
    let isLoading: Bool
    let emptyMessage: String
    var onSelect: (String) -> Void

    var body: some View {
        VStack(spacing: 0) {
            if isLoading && files.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().scaleEffect(0.75)
                    Text("正在检索项目文件…")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textSecondary)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
            } else if files.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textTertiary)
                    Text(emptyMessage)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textSecondary)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
            } else {
                ForEach(Array(files.prefix(6).enumerated()), id: \.element) { idx, path in
                    let fileName = (path as NSString).lastPathComponent
                    let dirName = (path as NSString).deletingLastPathComponent
                    Button {
                        PlumHaptics.selection()
                        onSelect(path)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "doc.text")
                                .font(.caption)
                                .foregroundStyle(PlumColors.textSecondary)
                                .frame(width: 18)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(fileName)
                                    .font(.caption.monospaced().weight(.medium))
                                    .foregroundStyle(PlumColors.textPrimary)
                                    .lineLimit(1)
                                if !dirName.isEmpty && dirName != "." {
                                    Text(dirName)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(PlumColors.textTertiary)
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                }
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if idx < min(files.count, 6) - 1 {
                        Divider().overlay(PlumColors.hairline).padding(.leading, 42)
                    }
                }
            }
        }
        .background(PlumColors.surfaceFloating, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(PlumColors.hairline, lineWidth: 0.75)
        )
        .shadow(color: .black.opacity(0.18), radius: 14, y: 2)
    }
}

// MARK: - Vendor Product Logo View

struct ModelVendorIconView: View {
    let vendor: ModelVendor
    var size: CGFloat = 16

    init(vendor: ModelVendor, size: CGFloat = 16) {
        self.vendor = vendor
        self.size = size
    }

    init(harnessId: String?, modelId: String, provider: String?, size: CGFloat = 16) {
        self.vendor = ModelVendor.resolve(harnessId: harnessId, modelId: modelId, provider: provider)
        self.size = size
    }

    var body: some View {
        if let assetName = vendor.assetName {
            Image(assetName)
                .resizable()
                .scaledToFit()
                .frame(width: size, height: size)
        } else {
            Image(systemName: "sparkles")
                .font(.system(size: size * 0.85, weight: .semibold))
                .foregroundStyle(PlumColors.brand)
                .frame(width: size, height: size)
        }
    }
}

// MARK: - Antigravity-Style Unified Model + Effort Pill (Single Capsule)

/// Mirrors Antigravity iOS Composer pill: `[ <VendorLogo>  ModelName  Effort ]`
/// (Model name in primary ink, effort level in muted secondary ink, zero clutter).
struct AntigravityModelPill: View {
    let harnesses: [HarnessInfo]
    let selection: ModelTarget?
    var fallbackLabel: String = "选择模型"
    var onTap: () -> Void

    private var activeEntry: (harness: HarnessInfo, model: HarnessModelOption)? {
        if let sel = selection {
            for h in harnesses where h.id == sel.harness {
                if let m = h.models?.first(where: { $0.model == sel.model }) {
                    return (h, m)
                }
            }
        }
        if let firstH = harnesses.first, let firstM = firstH.models?.first {
            return (firstH, firstM)
        }
        return nil
    }

    private var displayVendor: ModelVendor {
        if let sel = selection {
            return ModelVendor.resolve(
                harnessId: sel.harness,
                modelId: sel.model,
                provider: activeEntry?.model.provider
            )
        }
        if let entry = activeEntry {
            return ModelVendor.resolve(
                harnessId: entry.harness.id,
                modelId: entry.model.model,
                provider: entry.model.provider
            )
        }
        return .generic
    }

    private var displayModelTitle: String {
        if let sel = selection {
            if let entry = activeEntry, entry.model.model == sel.model {
                return entry.model.label ?? entry.model.model
            }
            return sel.model
        }
        if let entry = activeEntry {
            return entry.model.label ?? entry.model.model
        }
        return fallbackLabel
    }

    private var displayEffort: String? {
        if let explicit = selection?.reasoningEffort, !explicit.isEmpty {
            return explicit
        }
        return activeEntry?.model.resolvedDefaultEffort
    }

    var body: some View {
        Button {
            PlumHaptics.selection()
            onTap()
        } label: {
            HStack(spacing: 6) {
                ModelVendorIconView(vendor: displayVendor, size: 16)

                Text(displayModelTitle)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(PlumColors.textPrimary)
                    .lineLimit(1)

                if let eff = displayEffort {
                    Text(ReasoningEffortCatalog.labelZh(eff))
                        .font(.subheadline)
                        .foregroundStyle(PlumColors.textSecondary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(PlumColors.neutralAccent, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("选择模型与思考深度，当前 \(displayModelTitle)")
    }
}

// MARK: - Antigravity-Style Model Selection Sheet + Push Effort Detail

struct ModelEffortPickerSheet: View {
    private struct FlatModelRow: Identifiable {
        var id: String { "\(harness.id)::\(model.model)" }
        let harness: HarnessInfo
        let model: HarnessModelOption
        var vendor: ModelVendor {
            ModelVendor.resolve(harnessId: harness.id, modelId: model.model, provider: model.provider)
        }
    }

    @Environment(\.dismiss) private var dismiss
    let harnesses: [HarnessInfo]
    @Binding var selection: ModelTarget?

    private var allRows: [FlatModelRow] {
        var out: [FlatModelRow] = []
        for h in harnesses {
            for m in h.models ?? [] {
                out.append(FlatModelRow(harness: h, model: m))
            }
        }
        return out
    }

    private var activeRow: FlatModelRow? {
        if let sel = selection,
           let matched = allRows.first(where: { $0.harness.id == sel.harness && $0.model.model == sel.model }) {
            return matched
        }
        return allRows.first
    }

    private var activeEffort: String? {
        if let explicit = selection?.reasoningEffort, !explicit.isEmpty {
            return explicit
        }
        return activeRow?.model.resolvedDefaultEffort
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // Card 1: Clean single-column model catalog with crisp vendor logos
                    VStack(spacing: 0) {
                        ForEach(Array(allRows.enumerated()), id: \.element.id) { idx, row in
                            let isSelected = activeRow?.id == row.id
                            Button {
                                PlumHaptics.selection()
                                let nextEffort: String? = {
                                    if let prev = selection?.reasoningEffort, row.model.effectiveEfforts.contains(prev) {
                                        return prev
                                    }
                                    return row.model.resolvedDefaultEffort
                                }()
                                selection = ModelTarget(
                                    harness: row.harness.id,
                                    model: row.model.model,
                                    reasoningEffort: nextEffort
                                )
                            } label: {
                                HStack(spacing: 14) {
                                    ModelVendorIconView(vendor: row.vendor, size: 20)
                                        .frame(width: 24, height: 24)

                                    Text(row.model.label ?? row.model.model)
                                        .font(.body)
                                        .foregroundStyle(PlumColors.textPrimary)
                                        .lineLimit(1)

                                    Spacer()

                                    if isSelected {
                                        Image(systemName: "checkmark")
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(Color.accentColor)
                                    }
                                }
                                .padding(.horizontal, 18)
                                .padding(.vertical, 15)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if idx < allRows.count - 1 {
                                Divider()
                                    .overlay(PlumColors.hairline)
                                    .padding(.leading, 56)
                            }
                        }
                    }
                    .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: 22, style: .continuous))

                    // Card 2: Dedicated "思考深度" push row (matches Antigravity iOS "Effort   High >")
                    if let current = activeRow, !current.model.effectiveEfforts.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            NavigationLink {
                                EffortDetailView(
                                    modelTitle: current.model.label ?? current.model.model,
                                    efforts: current.model.effectiveEfforts,
                                    currentEffort: activeEffort ?? current.model.effectiveEfforts[0]
                                ) { chosenEffort in
                                    selection = ModelTarget(
                                        harness: current.harness.id,
                                        model: current.model.model,
                                        reasoningEffort: chosenEffort
                                    )
                                }
                            } label: {
                                HStack {
                                    Text("思考深度")
                                        .font(.body)
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Spacer()
                                    if let eff = activeEffort {
                                        Text(ReasoningEffortCatalog.labelZh(eff))
                                            .font(.body)
                                            .foregroundStyle(PlumColors.textSecondary)
                                    }
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PlumColors.textTertiary)
                                }
                                .padding(.horizontal, 18)
                                .padding(.vertical, 16)
                                .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                            }
                            .buttonStyle(.plain)

                            Text("更高的思考深度会在回复前进行更深入的推理。")
                                .font(.footnote)
                                .foregroundStyle(PlumColors.textSecondary)
                                .padding(.horizontal, 14)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 24)
            }
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("选择模型")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PlumColors.textPrimary)
                    }
                    .accessibilityLabel("关闭")
                }
            }
        }
    }
}

/// Level-2 Effort Selection View pushed from `ModelEffortPickerSheet` (1:1 Antigravity iOS design).
private struct EffortDetailView: View {
    let modelTitle: String
    let efforts: [String]
    @State var currentEffort: String
    var onSelect: (String) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                VStack(spacing: 0) {
                    ForEach(Array(efforts.enumerated()), id: \.element) { idx, effort in
                        let isSelected = currentEffort == effort
                        Button {
                            PlumHaptics.selection()
                            currentEffort = effort
                            onSelect(effort)
                        } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(ReasoningEffortCatalog.labelZh(effort))
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Text(ReasoningEffortCatalog.descriptionZh(effort))
                                        .font(.subheadline)
                                        .foregroundStyle(PlumColors.textSecondary)
                                }
                                Spacer()
                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 14)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if idx < efforts.count - 1 {
                            Divider()
                                .overlay(PlumColors.hairline)
                                .padding(.horizontal, 18)
                        }
                    }
                }
                .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: 22, style: .continuous))

                Text("更高的思考深度会在回复前进行更深入的推理。")
                    .font(.footnote)
                    .foregroundStyle(PlumColors.textSecondary)
                    .padding(.horizontal, 14)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 24)
        }
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle(modelTitle)
        .navigationBarTitleDisplayMode(.inline)
    }
}
