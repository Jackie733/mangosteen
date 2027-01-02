import SwiftUI

#if canImport(UIKit)
import UIKit
#endif

/// User-selectable appearance mode matching `apps/desktop/src/theme/tokens.rs`.
public enum PlumThemeMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .system: return "跟随系统"
        case .light: return "浅色"
        case .dark: return "深色"
        }
    }

    public var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

/// 5-token semantic status group aligned 1:1 with `apps/desktop/src/theme/tokens.rs` (`StatusColorTokens`).
public struct PlumStatusPalette: Sendable {
    public let raw: Color
    public let text: Color
    public let soft: Color
    public let solid: Color
    public let onSolid: Color

    public init(raw: Color, text: Color, soft: Color, solid: Color, onSolid: Color) {
        self.raw = raw
        self.text = text
        self.soft = soft
        self.solid = solid
        self.onSolid = onSolid
    }
}

/// Apple Studio Paper + Plum semantic color tokens synchronized 1:1 with
/// `apps/desktop/src/theme/tokens.rs` (Plum Light & Plum Dark, OKLab WCAG AA verified).
///
/// Key invariants:
/// - Plum Dark enforces monotonic `elevation = lightness`:
///   `navigator (#0C0C0F) < sunken (#101014) < paper (#141418) < raised (#1B1B21) < floating (#222229)`.
/// - Primary CTA is monochrome high-contrast (`#18181B` / `#F4F4F5`).
/// - Plum brand (`#7A2264` / `#DF86CC`) is strictly reserved for brand mark, focus rings, and restrained accents.
public enum PlumColors {
    public static func adaptive(lightHex: UInt32, darkHex: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1) -> Color {
        #if canImport(UIKit)
        return Color(UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let hex = isDark ? darkHex : lightHex
            let alpha = isDark ? darkAlpha : lightAlpha
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255.0,
                green: CGFloat((hex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(hex & 0xFF) / 255.0,
                alpha: alpha
            )
        })
        #else
        return Color(
            red: Double((lightHex >> 16) & 0xFF) / 255.0,
            green: Double((lightHex >> 8) & 0xFF) / 255.0,
            blue: Double(lightHex & 0xFF) / 255.0,
            opacity: Double(lightAlpha)
        )
        #endif
    }

    // MARK: - 5-Tier Surface Hierarchy (exact match to tokens.rs)

    /// Root grouped list backdrop (`--surface-navigator`).
    public static let surfaceNavigator = adaptive(lightHex: 0xF3F2F5, darkHex: 0x0C0C0F)
    /// Recessed code blocks, gutters, worklog rows (`--surface-sunken`).
    public static let surfaceSunken = adaptive(lightHex: 0xF5F5F7, darkHex: 0x101014)
    /// Primary content plane: conversation canvas, grouped cards, diff view (`--surface-paper`).
    public static let surfacePaper = adaptive(lightHex: 0xFFFFFF, darkHex: 0x141418)
    /// Elevated interactive containers (`--surface-raised`).
    public static let surfaceRaised = adaptive(lightHex: 0xFFFFFF, darkHex: 0x1B1B21)
    /// Floating popovers, command palettes (`--surface-floating`).
    public static let surfaceFloating = adaptive(lightHex: 0xFFFFFF, darkHex: 0x222229)

    // MARK: - Text & Hairlines

    public static let textPrimary = adaptive(lightHex: 0x18181B, darkHex: 0xF4F4F5)
    public static let textSecondary = adaptive(lightHex: 0x52525B, darkHex: 0xA1A1AA)
    public static let textTertiary = adaptive(lightHex: 0x616164, darkHex: 0xA1A1A4)

    public static let hairline = adaptive(lightHex: 0x18181B, darkHex: 0xF4F4F5, lightAlpha: 0.09, darkAlpha: 0.11)
    public static let borderStrong = adaptive(lightHex: 0x18181B, darkHex: 0xF4F4F5, lightAlpha: 0.16, darkAlpha: 0.19)
    public static let darkSpecularHighlight = adaptive(lightHex: 0xFFFFFF, darkHex: 0xFFFFFF, lightAlpha: 0.0, darkAlpha: 0.06)

    // MARK: - Monochrome High-Contrast Primary CTA (NEVER loud purple)

    public static let primary = adaptive(lightHex: 0x18181B, darkHex: 0xF4F4F5)
    public static let primaryForeground = adaptive(lightHex: 0xFFFFFF, darkHex: 0x141418)

    /// Neutral interactive press/selection tint (never dyed purple).
    public static let neutralAccent = adaptive(lightHex: 0x18181B, darkHex: 0xFFFFFF, lightAlpha: 0.055, darkAlpha: 0.065)
    public static let neutralActiveTint = adaptive(lightHex: 0x18181B, darkHex: 0xFFFFFF, lightAlpha: 0.095, darkAlpha: 0.11)

    // MARK: - Restrained Plum Brand Accent

    public static let brand = adaptive(lightHex: 0x7A2264, darkHex: 0xDF86CC)
    public static let brandSoft = adaptive(lightHex: 0xF2E9F0, darkHex: 0x352635)
    public static let brandOnSolid = adaptive(lightHex: 0xFFFFFF, darkHex: 0x141418)

    // MARK: - 4 WCAG AA Verified Functional Status Roles

    public static let info = PlumStatusPalette(
        raw: adaptive(lightHex: 0x0369A1, darkHex: 0x60A5FA),
        text: adaptive(lightHex: 0x00679F, darkHex: 0x60A5FA),
        soft: adaptive(lightHex: 0xE6F0F6, darkHex: 0x1F2A3A),
        solid: adaptive(lightHex: 0x0369A1, darkHex: 0x3276C7),
        onSolid: adaptive(lightHex: 0xFFFFFF, darkHex: 0xFFFFFF)
    )

    public static let success = PlumStatusPalette(
        raw: adaptive(lightHex: 0x15803D, darkHex: 0x34D399),
        text: adaptive(lightHex: 0x007232, darkHex: 0x34D399),
        soft: adaptive(lightHex: 0xE8F2EC, darkHex: 0x19312B),
        solid: adaptive(lightHex: 0x15803D, darkHex: 0x34D399),
        onSolid: adaptive(lightHex: 0xFFFFFF, darkHex: 0x18181B)
    )

    public static let warning = PlumStatusPalette(
        raw: adaptive(lightHex: 0xB45309, darkHex: 0xFBBF24),
        text: adaptive(lightHex: 0xA24800, darkHex: 0xFBBF24),
        soft: adaptive(lightHex: 0xF8EEE6, darkHex: 0x372E1A),
        solid: adaptive(lightHex: 0xB45309, darkHex: 0xFBBF24),
        onSolid: adaptive(lightHex: 0xFFFFFF, darkHex: 0x18181B)
    )

    public static let danger = PlumStatusPalette(
        raw: adaptive(lightHex: 0xC81E1E, darkHex: 0xF87171),
        text: adaptive(lightHex: 0xC31619, darkHex: 0xFE7676),
        soft: adaptive(lightHex: 0xFAE9E9, darkHex: 0x382326),
        solid: adaptive(lightHex: 0xC81E1E, darkHex: 0xCB484C),
        onSolid: adaptive(lightHex: 0xFFFFFF, darkHex: 0xFFFFFF)
    )

    // MARK: - Syntax Highlighting Palette (Crisp Light & Dark Editorial Code Theme)

    public static let codeKeyword = adaptive(lightHex: 0x7A2264, darkHex: 0xDF86CC)
    public static let codeType = adaptive(lightHex: 0x0369A1, darkHex: 0x7DD3FC)
    public static let codeString = adaptive(lightHex: 0x15803D, darkHex: 0x6EE7B7)
    public static let codeNumber = adaptive(lightHex: 0xB45309, darkHex: 0xFCD34D)
    public static let codeComment = adaptive(lightHex: 0x71717A, darkHex: 0x71717A)
    public static let codeAttribute = adaptive(lightHex: 0x9333EA, darkHex: 0xC4B5FD)
    public static let codePlain = textPrimary
}

/// Consistent 4pt spacing grid.
public enum PlumSpacing {
    public static let xs: CGFloat = 4
    public static let sm: CGFloat = 8
    public static let md: CGFloat = 12
    public static let lg: CGFloat = 16
    public static let xl: CGFloat = 20
    public static let xxl: CGFloat = 24
}

/// Concentric corner radius scale for iOS 27 spatial harmony.
public enum PlumRadius {
    public static let chip: CGFloat = 10
    public static let codeBlock: CGFloat = 14
    public static let bubble: CGFloat = 20
    public static let groupedCard: CGFloat = 22
    public static let composer: CGFloat = 26
    public static let sheet: CGFloat = 28
}

/// Semantic status tone helper.
public enum PlumTone: Sendable {
    case brand
    case info
    case success
    case warning
    case danger
    case muted

    public var text: Color {
        switch self {
        case .brand: return PlumColors.brand
        case .info: return PlumColors.info.text
        case .success: return PlumColors.success.text
        case .warning: return PlumColors.warning.text
        case .danger: return PlumColors.danger.text
        case .muted: return PlumColors.textSecondary
        }
    }

    public var raw: Color {
        switch self {
        case .brand: return PlumColors.brand
        case .info: return PlumColors.info.raw
        case .success: return PlumColors.success.raw
        case .warning: return PlumColors.warning.raw
        case .danger: return PlumColors.danger.raw
        case .muted: return PlumColors.textTertiary
        }
    }

    public var soft: Color {
        switch self {
        case .brand: return PlumColors.brandSoft
        case .info: return PlumColors.info.soft
        case .success: return PlumColors.success.soft
        case .warning: return PlumColors.warning.soft
        case .danger: return PlumColors.danger.soft
        case .muted: return PlumColors.surfaceSunken
        }
    }
}

/// Lightweight imperative haptic triggers aligned with Apple HIG tactile grammar.
@MainActor
public enum PlumHaptics {
    public static func selection() {
        #if canImport(UIKit)
        UISelectionFeedbackGenerator().selectionChanged()
        #endif
    }

    public static func light() {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    public static func soft() {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        #endif
    }

    public static func medium() {
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        #endif
    }

    public static func success() {
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        #endif
    }

    public static func warning() {
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        #endif
    }

    public static func error() {
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        #endif
    }
}
