import SwiftUI

#if canImport(UIKit)
import UIKit
#endif

/// Plum Light & Plum Dark semantic color tokens matching `src/web/styles/tokens.css`
/// and `ios-design-preview-1` (`overview.png`).
public enum PlumColors {
    public static func adaptive(lightHex: UInt32, darkHex: UInt32) -> Color {
        #if canImport(UIKit)
        return Color(UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? darkHex : lightHex
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255.0,
                green: CGFloat((hex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(hex & 0xFF) / 255.0,
                alpha: 1.0
            )
        })
        #else
        return Color(
            red: Double((lightHex >> 16) & 0xFF) / 255.0,
            green: Double((lightHex >> 8) & 0xFF) / 255.0,
            blue: Double(lightHex & 0xFF) / 255.0
        )
        #endif
    }

    public static let canvas = adaptive(lightHex: 0xF5F4F8, darkHex: 0x0C0C0F)
    public static let paper = adaptive(lightHex: 0xFFFFFF, darkHex: 0x1B1B21)
    public static let raised = adaptive(lightHex: 0xFFFFFF, darkHex: 0x222229)
    public static let sunken = adaptive(lightHex: 0xEFEDF2, darkHex: 0x28272E)
    public static let line = adaptive(lightHex: 0xE7E4EB, darkHex: 0x34323B)

    public static let textPrimary = adaptive(lightHex: 0x211E26, darkHex: 0xF6F2F8)
    public static let textMuted = adaptive(lightHex: 0x706A77, darkHex: 0xB5AFBD)

    public static let brand = adaptive(lightHex: 0x7A2264, darkHex: 0xDF86CC)
    public static let brandSoft = adaptive(lightHex: 0xF5E5F1, darkHex: 0x42233D)
    public static let brandOnSolid = adaptive(lightHex: 0xFFFFFF, darkHex: 0x2B0E21)

    public static let statusGood = adaptive(lightHex: 0x137553, darkHex: 0x70DBAD)
    public static let statusGoodSoft = adaptive(lightHex: 0xE5F4EE, darkHex: 0x173227)
    public static let statusWarning = adaptive(lightHex: 0x92580E, darkHex: 0xF6BB69)
    public static let statusWarningSoft = adaptive(lightHex: 0xFAF0E1, darkHex: 0x362815)
    public static let statusDanger = adaptive(lightHex: 0xB4343F, darkHex: 0xFF9399)
    public static let statusDangerSoft = adaptive(lightHex: 0xFBE9EB, darkHex: 0x391A1E)
    public static let statusInfo = adaptive(lightHex: 0x28629E, darkHex: 0x91C6FC)
    public static let statusInfoSoft = adaptive(lightHex: 0xE7F0FA, darkHex: 0x182A3E)

    public static let heroGradient = LinearGradient(
        colors: [
            Color(red: 0x56 / 255, green: 0x20 / 255, blue: 0x4F / 255),
            Color(red: 0x80 / 255, green: 0x28 / 255, blue: 0x6A / 255),
            Color(red: 0x9A / 255, green: 0x46 / 255, blue: 0x7E / 255),
        ],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )
}

public struct MangosteenFlowerMark: View {
    public var size: CGFloat

    public init(size: CGFloat = 32) {
        self.size = size
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
                .fill(PlumColors.brand)
            Image(systemName: "camera.macro")
                .font(.system(size: size * 0.52, weight: .semibold))
                .foregroundStyle(PlumColors.brandOnSolid)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

public struct PlumCard<Content: View>: View {
    private let content: Content

    public init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    public var body: some View {
        content
            .background(PlumColors.paper)
            .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
    }
}

public enum PlumTone: Sendable {
    case brand, good, warning, danger, info, muted

    public var foreground: Color {
        switch self {
        case .brand: return PlumColors.brand
        case .good: return PlumColors.statusGood
        case .warning: return PlumColors.statusWarning
        case .danger: return PlumColors.statusDanger
        case .info: return PlumColors.statusInfo
        case .muted: return PlumColors.textMuted
        }
    }

    public var background: Color {
        switch self {
        case .brand: return PlumColors.brandSoft
        case .good: return PlumColors.statusGoodSoft
        case .warning: return PlumColors.statusWarningSoft
        case .danger: return PlumColors.statusDangerSoft
        case .info: return PlumColors.statusInfoSoft
        case .muted: return PlumColors.sunken
        }
    }
}

public struct PlumGlyph: View {
    public let systemName: String
    public let tone: PlumTone
    public var size: CGFloat

    public init(_ systemName: String, tone: PlumTone = .brand, size: CGFloat = 31) {
        self.systemName = systemName
        self.tone = tone
        self.size = size
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                .fill(tone.background)
            Image(systemName: systemName)
                .font(.system(size: size * 0.48, weight: .semibold))
                .foregroundStyle(tone.foreground)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

public struct PlumStatusTag: View {
    public let text: String
    public let tone: PlumTone

    public init(_ text: String, tone: PlumTone = .muted) {
        self.text = text
        self.tone = tone
    }

    public var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(tone.background)
            .foregroundStyle(tone.foreground)
            .clipShape(Capsule())
    }
}

public struct PlumSectionHeader: View {
    public let title: String
    public var trailing: String?

    public init(_ title: String, trailing: String? = nil) {
        self.title = title
        self.trailing = trailing
    }

    public var body: some View {
        HStack {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(PlumColors.textMuted)
            Spacer()
            if let trailing {
                Text(trailing)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(PlumColors.textMuted)
            }
        }
        .padding(.horizontal, 4)
    }
}

public struct PlumPrimaryButton: View {
    public let title: String
    public var systemImage: String?
    public var isLoading: Bool
    public let action: () -> Void

    public init(_ title: String, systemImage: String? = nil, isLoading: Bool = false, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.isLoading = isLoading
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if isLoading {
                    ProgressView().tint(PlumColors.brandOnSolid)
                } else if let systemImage {
                    Image(systemName: systemImage)
                }
                Text(title).fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .background(PlumColors.brand)
            .foregroundStyle(PlumColors.brandOnSolid)
            .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
        }
    }
}

public struct PlumSoftButton: View {
    public let title: String
    public var systemImage: String?
    public var tone: PlumTone
    public let action: () -> Void

    public init(_ title: String, systemImage: String? = nil, tone: PlumTone = .brand, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.tone = tone
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let systemImage { Image(systemName: systemImage) }
                Text(title).fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .background(tone.background)
            .foregroundStyle(tone.foreground)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
    }
}

public struct PlumEmptyState: View {
    public let icon: String
    public let title: String
    public let subtitle: String
    public var actionTitle: String?
    public var action: (() -> Void)?

    public init(icon: String, title: String, subtitle: String, actionTitle: String? = nil, action: (() -> Void)? = nil) {
        self.icon = icon
        self.title = title
        self.subtitle = subtitle
        self.actionTitle = actionTitle
        self.action = action
    }

    public var body: some View {
        VStack(spacing: 12) {
            PlumGlyph(icon, tone: .brand, size: 46)
            Text(title)
                .font(.headline)
                .foregroundStyle(PlumColors.textPrimary)
            Text(subtitle)
                .font(.subheadline)
                .foregroundStyle(PlumColors.textMuted)
                .multilineTextAlignment(.center)
            if let actionTitle, let action {
                PlumPrimaryButton(actionTitle, action: action)
                    .padding(.top, 4)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PlumColors.paper)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
    }
}

/// Renders Markdown prose cleanly while extracting fenced code blocks into horizontally scrollable
/// monospace containers (preserving exact code/paths without line-wrapping corruption).
public struct PlumMarkdownView: View {
    private enum Segment: Identifiable {
        case prose(id: Int, text: String)
        case code(id: Int, language: String?, code: String)

        var id: Int {
            switch self {
            case .prose(let id, _), .code(let id, _, _): return id
            }
        }
    }

    public let markdown: String

    public init(_ markdown: String) {
        self.markdown = markdown
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Self.parseSegments(markdown)) { seg in
                switch seg {
                case .prose(_, let text):
                    if let attributed = try? AttributedString(
                        markdown: text,
                        options: AttributedString.MarkdownParsingOptions(
                            interpretedSyntax: .inlineOnlyPreservingWhitespace
                        )
                    ) {
                        Text(attributed)
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textPrimary)
                            .lineSpacing(3)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        Text(text)
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textPrimary)
                            .lineSpacing(3)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                case .code(_, let language, let code):
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text((language?.isEmpty == false ? language : nil) ?? "code")
                                .font(.caption2.monospaced())
                                .foregroundStyle(PlumColors.textMuted)
                            Spacer()
                            #if canImport(UIKit)
                            Button {
                                UIPasteboard.general.string = code
                            } label: {
                                Label("复制", systemImage: "doc.on.doc")
                                    .font(.caption2)
                                    .foregroundStyle(PlumColors.brand)
                            }
                            #endif
                        }
                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(code)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(PlumColors.textPrimary)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    .padding(10)
                    .background(PlumColors.sunken)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
        }
    }

    private static func parseSegments(_ raw: String) -> [Segment] {
        let lines = raw.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var segments: [Segment] = []
        var buffer: [String] = []
        var inCode = false
        var codeLang: String?
        var idx = 0

        func flushProse() {
            let joined = buffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                idx += 1
                segments.append(.prose(id: idx, text: joined))
            }
            buffer.removeAll()
        }

        for line in lines {
            if line.hasPrefix("```") {
                if !inCode {
                    flushProse()
                    inCode = true
                    codeLang = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                } else {
                    idx += 1
                    segments.append(.code(id: idx, language: codeLang, code: buffer.joined(separator: "\n")))
                    buffer.removeAll()
                    inCode = false
                    codeLang = nil
                }
            } else {
                buffer.append(line)
            }
        }
        if inCode {
            idx += 1
            segments.append(.code(id: idx, language: codeLang, code: buffer.joined(separator: "\n")))
        } else {
            flushProse()
        }
        return segments
    }
}

public enum PlumRelativeTime {
    public static func format(epochMs: Double) -> String {
        let seconds = max(0, Date().timeIntervalSince1970 - (epochMs / 1000.0))
        if seconds < 60 { return "刚刚" }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return "\(minutes) 分钟前" }
        let hours = Int(minutes / 60)
        if hours < 24 { return "\(hours) 小时前" }
        let days = Int(hours / 24)
        return "\(days) 天前"
    }

    public static func formatDuration(ms: Double) -> String {
        let sec = ms / 1000.0
        if sec < 1 { return "\(Int(ms))ms" }
        if sec < 60 { return String(format: "%.1fs", sec) }
        let mins = Int(sec / 60)
        let rem = Int(sec) % 60
        return "\(mins)m \(rem)s"
    }
}

/// Privacy screen shield displayed when the app enters the iOS App Switcher (`scenePhase != .active`).
public struct PrivacyShieldOverlay: View {
    public init() {}

    public var body: some View {
        ZStack {
            PlumColors.canvas.ignoresSafeArea()
            VStack(spacing: 14) {
                MangosteenFlowerMark(size: 64)
                Text("Mangosteen")
                    .font(.title3.bold())
                    .foregroundStyle(PlumColors.textPrimary)
                Text("敏感任务内容已隐藏")
                    .font(.footnote)
                    .foregroundStyle(PlumColors.textMuted)
            }
        }
    }
}
