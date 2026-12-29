import MangosteenCrypto
import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI
import UIKit
import Vision
import VisionKit

/// Screen #14: First-launch welcome & privacy architecture introduction.
struct WelcomeView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    var onStartPairing: () -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                VStack(spacing: 14) {
                    MangosteenFlowerMark(size: 72)
                    Text("欢迎使用 Mangosteen")
                        .font(.title.bold())
                        .foregroundStyle(PlumColors.textPrimary)
                    Text("零云端、端到端加密的移动端任务控制台。随时随地审批、追问、看 Diff 与确认交付。")
                        .font(.subheadline)
                        .foregroundStyle(PlumColors.textMuted)
                        .multilineTextAlignment(.center)
                }
                .padding(.top, 28)

                PlumCard {
                    VStack(alignment: .leading, spacing: 16) {
                        welcomeRow(
                            icon: "lock.shield.fill",
                            tone: .brand,
                            title: "Noise 端到端加密",
                            detail: "所有代码、对话与指令仅在你的 iPhone 与开发电脑之间解密，中继服务器无法读取明文。"
                        )
                        Divider()
                        welcomeRow(
                            icon: "desktopcomputer",
                            tone: .info,
                            title: "多台开发设备直连",
                            detail: "同时连接 Ubuntu、WSL 或 macOS 主机，项目与任务按设备严格隔离不串台。"
                        )
                        Divider()
                        welcomeRow(
                            icon: "hand.raised.fill",
                            tone: .good,
                            title: "安全边界与人工兜底",
                            detail: "敏感审批与交付受 Face ID 保护；交互式终端保留在电脑端，手机专注决策与审阅。"
                        )
                    }
                    .padding(18)
                }

                VStack(spacing: 12) {
                    PlumPrimaryButton("扫描二维码配对电脑", systemImage: "qrcode.viewfinder") {
                        appModel.hasSeenWelcome = true
                        dismiss()
                        onStartPairing()
                    }
                    PlumSoftButton("先浏览界面，稍后配对", tone: .muted) {
                        appModel.hasSeenWelcome = true
                        dismiss()
                    }
                }
            }
            .padding(20)
        }
        .background(PlumColors.canvas.ignoresSafeArea())
    }

    private func welcomeRow(icon: String, tone: PlumTone, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            PlumGlyph(icon, tone: tone, size: 36)
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(PlumColors.textMuted)
            }
        }
    }
}

/// Real camera QR scanner backed by Apple VisionKit (`DataScannerViewController`).
/// Camera permission is requested ONLY when the user opens the scan tab.
struct QRCodeScannerView: UIViewControllerRepresentable {
    var onScanned: (String) -> Void

    static var isCameraScanningAvailable: Bool {
        DataScannerViewController.isSupported && DataScannerViewController.isAvailable
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onScanned: onScanned)
    }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: true,
            isHighlightingEnabled: true
        )
        controller.delegate = context.coordinator
        try? controller.startScanning()
        return controller
    }

    func updateUIViewController(_ uiViewController: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: DataScannerViewController, coordinator: Coordinator) {
        uiViewController.stopScanning()
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let onScanned: (String) -> Void
        private var hasDelivered = false

        init(onScanned: @escaping (String) -> Void) {
            self.onScanned = onScanned
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            deliverFirstPayload(from: addedItems, scanner: dataScanner)
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
            deliverFirstPayload(from: [item], scanner: dataScanner)
        }

        private func deliverFirstPayload(from items: [RecognizedItem], scanner: DataScannerViewController) {
            guard !hasDelivered else { return }
            for item in items {
                if case .barcode(let barcode) = item,
                   let payload = barcode.payloadStringValue,
                   payload.hasPrefix("mangosteen://pair#") {
                    hasDelivered = true
                    scanner.stopScanning()
                    onScanned(payload)
                    return
                }
            }
        }
    }
}

/// Screens #15 (Scan / Manual Paste), #16 (SAS 6-digit verification), and #25 (Expired / Used Invite Error).
struct PairingFlowSheet: View {
    enum InputMode: String, CaseIterable {
        case scan = "扫码配对"
        case paste = "粘贴链接"
    }

    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel

    @State private var inputMode: InputMode
    @State private var uriText: String = ""
    @State private var relayToken: String = ""
    @State private var sasCode: String?
    @State private var errorText: String?
    @State private var isInviteExpiredError = false
    @State private var isPairing = false
    @State private var parsedInvite: ParsedPairingURI?

    init(appModel: AppModel, initialInvite: ParsedPairingURI? = nil) {
        self.appModel = appModel
        self._parsedInvite = State(initialValue: initialInvite)
        self._inputMode = State(initialValue: QRCodeScannerView.isCameraScanningAvailable ? .scan : .paste)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    if let sasCode {
                        sasVerificationView(code: sasCode)
                    } else if isInviteExpiredError {
                        inviteExpiredErrorView
                    } else {
                        pairingInputView
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("配对开发设备")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear {
                if parsedInvite != nil && !isPairing {
                    startPairing()
                }
            }
        }
    }

    /// Screen #16: SAS 6-digit confirmation code matching both iPhone and Desktop.
    private func sasVerificationView(code: String) -> some View {
        VStack(spacing: 16) {
            PlumCard {
                VStack(spacing: 14) {
                    PlumGlyph("checkmark.shield.fill", tone: .brand, size: 48)
                    Text("请核对电脑与手机上的确认码")
                        .font(.headline)
                        .foregroundStyle(PlumColors.textPrimary)
                    Text(formatSasCode(code))
                        .font(.system(size: 38, weight: .bold, design: .monospaced))
                        .tracking(4)
                        .foregroundStyle(PlumColors.brand)
                        .padding(.vertical, 14)
                        .frame(maxWidth: .infinity)
                        .background(PlumColors.brandSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                    if let invite = parsedInvite {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text("设备公钥指纹")
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                                Spacer()
                                Text(invite.fingerprint)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(PlumColors.textPrimary)
                            }
                            HStack {
                                Text("邀请编号")
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                                Spacer()
                                Text(invite.inviteId)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(PlumColors.textPrimary)
                            }
                        }
                        .padding(12)
                        .background(PlumColors.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    Text("确认两端数字完全一致后，在电脑端执行 `mgs mobile approve \(parsedInvite?.inviteId ?? "")` 或在桌面端点击「批准此 iPhone」。")
                        .font(.footnote)
                        .foregroundStyle(PlumColors.textMuted)
                        .multilineTextAlignment(.center)

                    ProgressView("等待开发设备批准…")
                        .padding(.top, 4)
                }
                .padding(18)
            }
        }
    }

    /// Screen #25: Dedicated recovery state when single-use pairing invite is expired or already consumed.
    private var inviteExpiredErrorView: some View {
        PlumCard {
            VStack(spacing: 14) {
                PlumGlyph("qrcode.viewfinder", tone: .warning, size: 52)
                Text("配对邀请已失效")
                    .font(.title3.bold())
                    .foregroundStyle(PlumColors.textPrimary)
                Text(errorText ?? "一次性配对二维码已过期或已被使用。出于安全考虑，每个邀请码仅允许使用一次。")
                    .font(.subheadline)
                    .foregroundStyle(PlumColors.textMuted)
                    .multilineTextAlignment(.center)
                Text("请在开发电脑重新运行 `mgs mobile pair` 生成新的二维码。")
                    .font(.caption.monospaced())
                    .padding(10)
                    .frame(maxWidth: .infinity)
                    .background(PlumColors.sunken)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                PlumPrimaryButton("重新扫码或输入新链接", systemImage: "arrow.clockwise") {
                    parsedInvite = nil
                    uriText = ""
                    errorText = nil
                    isInviteExpiredError = false
                    isPairing = false
                }
            }
            .padding(20)
        }
    }

    /// Screen #15: Camera scanner + manual paste (explicitly never auto-reads clipboard).
    private var pairingInputView: some View {
        VStack(spacing: 16) {
            Picker("配对方式", selection: $inputMode) {
                ForEach(InputMode.allCases, id: \.self) { mode in
                    Text(mode.rawValue).tag(mode)
                }
            }
            .pickerStyle(.segmented)

            if inputMode == .scan {
                PlumCard {
                    VStack(spacing: 12) {
                        if QRCodeScannerView.isCameraScanningAvailable {
                            QRCodeScannerView { scanned in
                                uriText = scanned
                                startPairing()
                            }
                            .frame(height: 290)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                            Text("将取景框对准电脑端 `mgs mobile pair` 显示的二维码")
                                .font(.footnote)
                                .foregroundStyle(PlumColors.textMuted)
                        } else {
                            PlumEmptyState(
                                icon: "camera.fill",
                                title: "当前设备不支持相机扫码",
                                subtitle: "请切换到「粘贴链接」，将电脑生成的 `mangosteen://pair#...` 链接粘贴进来。",
                                actionTitle: "切换为粘贴链接"
                            ) {
                                inputMode = .paste
                            }
                        }
                    }
                    .padding(14)
                }
            } else {
                PlumCard {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("粘贴一次性配对链接")
                            .font(.headline)
                        Text("在开发电脑运行 `mgs mobile pair` 获取配对链接（以 `mangosteen://pair#` 开头）。出于隐私保护，应用不会自动读取剪贴板。")
                            .font(.footnote)
                            .foregroundStyle(PlumColors.textMuted)
                        TextField("mangosteen://pair#v=1&rid=...", text: $uriText, axis: .vertical)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.system(.footnote, design: .monospaced))
                            .lineLimit(3...6)
                            .padding(10)
                            .background(PlumColors.sunken)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .padding(16)
                }
            }

            PlumCard {
                VStack(alignment: .leading, spacing: 8) {
                    Text("可选：自建中继访问令牌（RELAY_TOKEN）")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PlumColors.textMuted)
                    SecureField("仅当你的 ECS 盲中继启用了 Token 时填写", text: $relayToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.footnote)
                        .padding(10)
                        .background(PlumColors.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .padding(16)
            }

            if let errorText {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(PlumColors.statusDanger)
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(PlumColors.statusDanger)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(PlumColors.statusDangerSoft)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            if inputMode == .paste || parsedInvite != nil {
                PlumPrimaryButton(
                    isPairing ? "正在建立加密握手…" : "开始配对",
                    systemImage: "link.badge.plus",
                    isLoading: isPairing
                ) {
                    startPairing()
                }
                .disabled(isPairing || (parsedInvite == nil && uriText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            }
        }
    }

    private func startPairing() {
        errorText = nil
        isInviteExpiredError = false
        let invite: ParsedPairingURI
        do {
            invite = try parsedInvite ?? ParsedPairingURI.parse(uriText)
            parsedInvite = invite
        } catch {
            errorText = error.localizedDescription
            return
        }

        isPairing = true
        let deviceName = UIDevice.current.name
        let token = relayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let client = NoisePairingClient(
            invite: invite,
            clientKeys: appModel.clientKeys,
            clientName: deviceName,
            relayToken: token.isEmpty ? nil : token
        )

        Task {
            do {
                for try await step in client.pairStream() {
                    switch step {
                    case .sasReady(let code):
                        self.sasCode = code
                    case .approved(let outcome):
                        let record = PairedRuntimeRecord(
                            runtimeId: outcome.runtimeId,
                            clientId: outcome.clientId,
                            displayName: outcome.hostName,
                            runtimePublicKeyB64: invite.runtimePublicKeyB64,
                            fingerprint: invite.fingerprint,
                            lanAddress: invite.lanAddress,
                            relayUrl: invite.relayUrl,
                            relayToken: token.isEmpty ? nil : token,
                            routePreference: .automatic,
                            policy: outcome.policy,
                            lastSyncedAt: Date()
                        )
                        appModel.addPairedRuntime(record)
                        dismiss()
                    }
                }
            } catch let err as TransportError {
                sasCode = nil
                isPairing = false
                if let code = err.serverCode, code == "conflict" || code == "not_found" {
                    isInviteExpiredError = true
                }
                errorText = err.localizedDescription
            } catch {
                sasCode = nil
                isPairing = false
                errorText = error.localizedDescription
            }
        }
    }
}
