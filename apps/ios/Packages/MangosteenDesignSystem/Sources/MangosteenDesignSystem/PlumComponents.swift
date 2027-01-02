import SwiftUI

#if canImport(UIKit)
import UIKit
#endif

/// Official Mangosteen brand mark (renders `BrandLogo` from the app bundle on iOS,
/// with a native 6-petal mangosteen vector fallback for packages & previews).
public struct MangosteenMark: View {
    public var size: CGFloat

    public init(size: CGFloat = 24) {
        self.size = size
    }

    public var body: some View {
        Group {
            #if canImport(UIKit)
            if let img = UIImage(named: "BrandLogo") {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
            } else {
                mangosteenVectorMark
            }
            #else
            mangosteenVectorMark
            #endif
        }
        .accessibilityHidden(true)
    }

    private var mangosteenVectorMark: some View {
        Canvas { ctx, canvasSize in
            let side = min(canvasSize.width, canvasSize.height)
            let center = CGPoint(x: canvasSize.width / 2, y: canvasSize.height / 2)
            let outerR = side * 0.48
            let outerRect = CGRect(x: center.x - outerR, y: center.y - outerR, width: outerR * 2, height: outerR * 2)
            ctx.fill(
                Path(ellipseIn: outerRect),
                with: .radialGradient(
                    Gradient(colors: [Color(red: 0.49, green: 0.14, blue: 0.41), Color(red: 0.30, green: 0.08, blue: 0.26)]),
                    center: CGPoint(x: center.x, y: center.y - outerR * 0.2),
                    startRadius: 0,
                    endRadius: outerR * 1.15
                )
            )

            // 6 clean white mangosteen carpels
            let innerDist = outerR * 0.16
            let petalLen = outerR * 0.62
            let petalHalfW = outerR * 0.24
            for i in 0..<6 {
                let angle = Double(i) * (.pi / 3.0) - (.pi / 2.0)
                ctx.drawLayer { layer in
                    layer.translateBy(x: center.x, y: center.y)
                    layer.rotate(by: .radians(angle))
                    var p = Path()
                    p.move(to: CGPoint(x: innerDist, y: 0))
                    p.addQuadCurve(
                        to: CGPoint(x: innerDist + petalLen, y: 0),
                        control: CGPoint(x: innerDist + petalLen * 0.62, y: -petalHalfW)
                    )
                    p.addQuadCurve(
                        to: CGPoint(x: innerDist, y: 0),
                        control: CGPoint(x: innerDist + petalLen * 0.62, y: petalHalfW)
                    )
                    p.closeSubpath()
                    layer.fill(p, with: .color(.white.opacity(0.96)))
                }
            }
        }
        .frame(width: size, height: size)
    }
}

/// Modern breathing Mangosteen product logo used during live Agent thinking & execution.
public struct AgentLogoPulseMark: View {
    public var size: CGFloat
    public var isAnimating: Bool

    @State private var pulse = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(size: CGFloat = 20, isAnimating: Bool = true) {
        self.size = size
        self.isAnimating = isAnimating
    }

    public var body: some View {
        ZStack {
            if isAnimating && !reduceMotion {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                PlumColors.brand.opacity(pulse ? 0.34 : 0.10),
                                PlumColors.brand.opacity(0.0),
                            ],
                            center: .center,
                            startRadius: size * 0.2,
                            endRadius: size * 0.95
                        )
                    )
                    .frame(width: size * 1.85, height: size * 1.85)
                    .scaleEffect(pulse ? 1.08 : 0.88)
            }

            MangosteenMark(size: size)
                .clipShape(Circle())
                .scaleEffect(isAnimating && !reduceMotion ? (pulse ? 1.04 : 0.94) : 1.0)
                .opacity(isAnimating && !reduceMotion ? (pulse ? 1.0 : 0.82) : 1.0)
        }
        .frame(width: size, height: size)
        .onAppear {
            guard isAnimating && !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.35).repeatForever(autoreverses: true)) {
                pulse = true
            }
        }
        .onChange(of: isAnimating) { _, active in
            if active && !reduceMotion {
                withAnimation(.easeInOut(duration: 1.35).repeatForever(autoreverses: true)) {
                    pulse = true
                }
            } else {
                withAnimation(.easeOut(duration: 0.2)) {
                    pulse = false
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// Minimalist breathing cursor dot appended while an AI response is actively streaming.
public struct StreamingPulseCursor: View {
    @State private var pulse = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init() {}

    public var body: some View {
        Circle()
            .fill(PlumColors.brand)
            .frame(width: 8, height: 8)
            .scaleEffect(reduceMotion ? 1.0 : (pulse ? 1.12 : 0.78))
            .opacity(reduceMotion ? 0.85 : (pulse ? 1.0 : 0.35))
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.75).repeatForever(autoreverses: true)) {
                    pulse = true
                }
            }
            .accessibilityHidden(true)
    }
}

/// Quiet borderless micro-action copy button for the assistant message footer (ChatGPT / Claude style).
public struct PlumQuietCopyButton: View {
    public let textToCopy: String
    @State private var copied = false

    public init(text: String) {
        self.textToCopy = text
    }

    public var body: some View {
        Button {
            #if canImport(UIKit)
            UIPasteboard.general.string = textToCopy
            #endif
            PlumHaptics.light()
            withAnimation(.snappy(duration: 0.2)) {
                copied = true
            }
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                withAnimation(.snappy(duration: 0.2)) {
                    copied = false
                }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 13, weight: .medium))
                .contentTransition(.symbolEffect(.replace))
                .foregroundStyle(copied ? PlumColors.success.text : PlumColors.textTertiary)
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "已复制" : "复制回复")
    }
}

/// Minimal visual anchor for task rows (replaces noisy 36pt colorful square icons).
public struct PlumStatusAnchor: View {
    public enum Kind: Sendable, Equatable {
        case running
        case attention
        case checksFailed
        case reviewConcern
        case readyToDeliver
        case idle
        case offline
        case closed
    }

    public let kind: Kind

    public init(_ kind: Kind) {
        self.kind = kind
    }

    public var body: some View {
        ZStack {
            switch kind {
            case .running:
                Image(systemName: "circle.dotted.circle")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(PlumColors.info.raw)
                    .symbolEffect(.pulse, isActive: true)
            case .attention:
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(PlumColors.warning.raw)
            case .checksFailed:
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(PlumColors.danger.raw)
            case .reviewConcern:
                Image(systemName: "sparkle")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(PlumColors.warning.raw)
            case .readyToDeliver:
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(PlumColors.success.raw)
            case .idle:
                Circle()
                    .fill(PlumColors.textTertiary.opacity(0.45))
                    .frame(width: 7, height: 7)
            case .offline:
                Image(systemName: "wifi.slash")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PlumColors.textTertiary)
            case .closed:
                Image(systemName: "checkmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(PlumColors.textTertiary)
            }
        }
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }
}

/// Compact semantic pill used sparingly for high-value signals (never stacked across every row).
public struct PlumBadge: View {
    public let text: String
    public let tone: PlumTone

    public init(_ text: String, tone: PlumTone = .muted) {
        self.text = text
        self.tone = tone
    }

    public var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .monospacedDigit()
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(tone.soft, in: Capsule())
            .foregroundStyle(tone.text)
    }
}

/// Monochrome high-contrast primary action button aligned with `docs/design/principles.md`.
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
        Button {
            PlumHaptics.soft()
            action()
        } label: {
            HStack(spacing: 7) {
                if isLoading {
                    ProgressView()
                        .tint(PlumColors.primaryForeground)
                        .scaleEffect(0.85)
                } else if let systemImage {
                    Image(systemName: systemImage)
                        .font(.subheadline.weight(.semibold))
                }
                Text(title)
                    .font(.subheadline.weight(.semibold))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 13)
            .padding(.horizontal, 16)
            .background(PlumColors.primary, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            .foregroundStyle(PlumColors.primaryForeground)
        }
        .buttonStyle(.plain)
    }
}

/// Neutral or semantic secondary button.
public struct PlumSecondaryButton: View {
    public let title: String
    public var systemImage: String?
    public var tone: PlumTone
    public let action: () -> Void

    public init(_ title: String, systemImage: String? = nil, tone: PlumTone = .muted, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.tone = tone
        self.action = action
    }

    public var body: some View {
        Button {
            PlumHaptics.selection()
            action()
        } label: {
            HStack(spacing: 6) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.subheadline.weight(.medium))
                }
                Text(title)
                    .font(.subheadline.weight(.semibold))
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .padding(.horizontal, 14)
            .background(tone.soft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .foregroundStyle(tone == .muted ? PlumColors.textPrimary : tone.text)
        }
        .buttonStyle(.plain)
    }
}

/// Inset grouped surface container following Apple native iOS grouped list craft.
public struct PlumInsetGroup<Content: View>: View {
    private let content: Content

    public init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    public var body: some View {
        content
            .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: PlumRadius.groupedCard, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: PlumRadius.groupedCard, style: .continuous)
                    .strokeBorder(PlumColors.darkSpecularHighlight, lineWidth: 0.5)
            )
    }
}

/// Quiet uppercase/footnote section header with optional right disclosure.
public struct PlumSectionHeader: View {
    public let title: String
    public var count: Int?
    public var actionTitle: String?
    public var action: (() -> Void)?

    public init(_ title: String, count: Int? = nil, actionTitle: String? = nil, action: (() -> Void)? = nil) {
        self.title = title
        self.count = count
        self.actionTitle = actionTitle
        self.action = action
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(PlumColors.textSecondary)
            if let count {
                Text("\(count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(PlumColors.textTertiary)
            }
            Spacer()
            if let action {
                Button {
                    PlumHaptics.selection()
                    action()
                } label: {
                    HStack(spacing: 3) {
                        if let actionTitle {
                            Text(actionTitle)
                                .font(.footnote.weight(.medium))
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(PlumColors.textSecondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 6)
    }
}

/// In-place copy button that swaps its SF Symbol to a green checkmark (zero routine toast!).
public struct PlumCopyIconButton: View {
    public let textToCopy: String
    public var label: String?
    @State private var copied = false

    public init(text: String, label: String? = nil) {
        self.textToCopy = text
        self.label = label
    }

    public var body: some View {
        Button {
            #if canImport(UIKit)
            UIPasteboard.general.string = textToCopy
            #endif
            PlumHaptics.light()
            withAnimation(.snappy(duration: 0.2)) {
                copied = true
            }
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                withAnimation(.snappy(duration: 0.2)) {
                    copied = false
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
                if let label {
                    Text(copied ? "已复制" : label)
                }
            }
            .font(.caption2.weight(.medium))
            .foregroundStyle(copied ? PlumColors.success.text : PlumColors.textSecondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(PlumColors.neutralAccent, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "已复制" : "复制")
    }
}

/// Calm sweeping highlight shimmer label used during live model thinking or status phases.
public struct PlumShimmerLabel: View {
    public let text: String
    @State private var phase: CGFloat = -0.5
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ text: String) {
        self.text = text
    }

    public var body: some View {
        Text(text)
            .foregroundStyle(PlumColors.textSecondary)
            .overlay {
                if !reduceMotion {
                    LinearGradient(
                        colors: [.clear, PlumColors.textPrimary.opacity(0.85), .clear],
                        startPoint: UnitPoint(x: phase - 0.3, y: 0.5),
                        endPoint: UnitPoint(x: phase + 0.3, y: 0.5)
                    )
                    .mask(Text(text))
                    .allowsHitTesting(false)
                }
            }
            .onAppear {
                guard !reduceMotion else { return }
                phase = -0.5
                withAnimation(.linear(duration: 1.55).repeatForever(autoreverses: false)) {
                    phase = 1.5
                }
            }
    }
}

/// Clean editorial empty state without heavy card chrome.
public struct PlumEmptyView: View {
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
            Image(systemName: icon)
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(PlumColors.textTertiary)
                .padding(.bottom, 2)
            Text(title)
                .font(.headline)
                .foregroundStyle(PlumColors.textPrimary)
            Text(subtitle)
                .font(.subheadline)
                .foregroundStyle(PlumColors.textSecondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 290)
            if let actionTitle, let action {
                PlumPrimaryButton(actionTitle, action: action)
                    .frame(maxWidth: 220)
                    .padding(.top, 8)
            }
        }
        .padding(.vertical, 36)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
    }
}

/// Compact monospaced time formatters for list rows and run durations.
public enum PlumRelativeTime {
    public static func short(epochMs: Double, now: Date = Date()) -> String {
        let seconds = max(0, now.timeIntervalSince1970 - (epochMs / 1000.0))
        if seconds < 45 { return "刚刚" }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return "\(minutes)m" }
        let hours = Int(minutes / 60)
        if hours < 24 { return "\(hours)h" }
        let days = Int(hours / 24)
        if days < 30 { return "\(days)d" }
        let months = Int(days / 30)
        return "\(months)月"
    }

    public static func verbose(epochMs: Double, now: Date = Date()) -> String {
        let seconds = max(0, now.timeIntervalSince1970 - (epochMs / 1000.0))
        if seconds < 45 { return "刚刚" }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return "\(minutes) 分钟前" }
        let hours = Int(minutes / 60)
        if hours < 24 { return "\(hours) 小时前" }
        let days = Int(hours / 24)
        return "\(days) 天前"
    }

    public static func duration(ms: Double) -> String {
        let sec = ms / 1000.0
        if sec < 1 { return "\(Int(ms))ms" }
        if sec < 60 { return String(format: "%.1fs", sec) }
        let mins = Int(sec / 60)
        let rem = Int(sec) % 60
        return "\(mins)m \(rem)s"
    }
}

/// Privacy shield displayed in iOS App Switcher or when Face ID lock is engaged.
public struct PrivacyShieldOverlay: View {
    public var isLocked: Bool

    public init(isLocked: Bool = false) {
        self.isLocked = isLocked
    }

    public var body: some View {
        ZStack {
            PlumColors.surfacePaper.ignoresSafeArea()
            VStack(spacing: 16) {
                MangosteenMark(size: 56)
                Text("Mangosteen")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                if isLocked {
                    Label("轻点使用 Face ID 解锁", systemImage: "faceid")
                        .font(.subheadline)
                        .foregroundStyle(PlumColors.textSecondary)
                }
            }
        }
    }
}
