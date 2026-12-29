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
    public static let statusWarning = adaptive(lightHex: 0x92580E, darkHex: 0xF6BB69)
    public static let statusDanger = adaptive(lightHex: 0xB4343F, darkHex: 0xFF9399)
    public static let statusInfo = adaptive(lightHex: 0x28629E, darkHex: 0x91C6FC)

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
