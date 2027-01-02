import AVFoundation
import MangosteenCrypto
import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI
import UIKit
import Vision
import VisionKit

/// Real camera QR scanner backed by Apple VisionKit (`DataScannerViewController`).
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
            isGuidanceEnabled: false,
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

/// Immersive full-bleed dark camera QR pairing with floating Liquid Glass paste toggle,
/// grouped 6-digit SAS confirmation (`482 · 917`), and expired-invite recovery.
struct PairingFlowSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore

    @State private var showManualPaste: Bool
    @State private var uriText: String = ""
    @State private var relayToken: String = ""
    @State private var showRelayTokenField = false
    @State private var torchOn = false
    @State private var sasCode: String?
    @State private var errorText: String?
    @State private var isInviteExpiredError = false
    @State private var isPairing = false
    @State private var parsedInvite: ParsedPairingURI?

    init(store: WorkspaceStore, initialInvite: ParsedPairingURI? = nil) {
        self.store = store
        self._parsedInvite = State(initialValue: initialInvite)
        self._showManualPaste = State(initialValue: !QRCodeScannerView.isCameraScanningAvailable)
    }

    var body: some View {
        NavigationStack {
            Group {
                if let sasCode {
                    sasVerificationView(code: sasCode)
                } else if isInviteExpiredError {
                    inviteExpiredView
                } else if isPairing {
                    connectingPairingView
                } else if showManualPaste {
                    manualPasteView
                } else {
                    immersiveScannerView
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        setTorch(false)
                        dismiss()
                    }
                }
                if !showManualPaste && !isPairing && sasCode == nil && !isInviteExpiredError {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            torchOn.toggle()
                            setTorch(torchOn)
                            PlumHaptics.light()
                        } label: {
                            Image(systemName: torchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                        }
                    }
                }
            }
            .onAppear {
                if parsedInvite != nil && !isPairing {
                    startPairing()
                }
            }
            .onDisappear {
                setTorch(false)
            }
        }
    }

    // MARK: - Full-Bleed Camera Scanner

    private var immersiveScannerView: some View {
        ZStack {
            QRCodeScannerView { scanned in
                PlumHaptics.medium()
                uriText = scanned
                startPairing()
            }
            .ignoresSafeArea()

            // Subtle corner reticle overlay
            VStack {
                Spacer()
                RoundedRectangle(cornerRadius: 28, style: .continuous)
                    .strokeBorder(.white.opacity(0.85), lineWidth: 2.5)
                    .frame(width: 244, height: 244)
                    .shadow(color: .black.opacity(0.4), radius: 12)
                Text("对准电脑端 mgs mobile pair 二维码")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.top, 20)
                Spacer()

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(PlumColors.danger.solid, in: Capsule())
                        .padding(.bottom, 8)
                }

                Button {
                    PlumHaptics.selection()
                    setTorch(false)
                    showManualPaste = true
                } label: {
                    Label("粘贴配对链接", systemImage: "link")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 12)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
                .padding(.bottom, 26)
            }
        }
        .navigationTitle("扫码配对")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarColorScheme(.dark, for: .navigationBar)
    }

    // MARK: - Manual Link Entry

    private var manualPasteView: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumInsetGroup {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("粘贴配对链接")
                            .font(.headline)
                            .foregroundStyle(PlumColors.textPrimary)
                        TextField("mangosteen://pair#v=1&rid=...", text: $uriText, axis: .vertical)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.system(.footnote, design: .monospaced))
                            .lineLimit(3...6)
                            .padding(12)
                            .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                        DisclosureGroup("中继访问密钥（可选）", isExpanded: $showRelayTokenField) {
                            SecureField("仅自建中继启用密钥时填写", text: $relayToken)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(.footnote)
                                .padding(10)
                                .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .padding(.top, 6)
                        }
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(PlumColors.textSecondary)
                    }
                    .padding(16)
                }

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(PlumColors.danger.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                PlumPrimaryButton(isPairing ? "正在建立加密连接…" : "开始配对", systemImage: "link.badge.plus", isLoading: isPairing) {
                    startPairing()
                }
                .disabled(isPairing || (parsedInvite == nil && uriText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))

                if QRCodeScannerView.isCameraScanningAvailable {
                    Button("返回相机扫码") {
                        showManualPaste = false
                    }
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(PlumColors.brand)
                    .padding(.top, 4)
                }
            }
            .padding(PlumSpacing.lg)
        }
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("粘贴配对链接")
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - Connecting Handshake State

    private var connectingPairingView: some View {
        VStack(spacing: 20) {
            Spacer()
            ZStack {
                Circle()
                    .fill(PlumColors.brand.opacity(0.14))
                    .frame(width: 76, height: 76)
                Image(systemName: "lock.shield.fill")
                    .font(.system(size: 32))
                    .foregroundStyle(PlumColors.brand)
            }
            VStack(spacing: 8) {
                Text("正在建立加密连接")
                    .font(.title3.weight(.bold))
                    .foregroundStyle(PlumColors.textPrimary)
                if let route = parsedInvite?.lanAddress ?? parsedInvite?.relayUrl {
                    Text(route)
                        .font(.caption.monospaced())
                        .foregroundStyle(PlumColors.textSecondary)
                }
            }
            HStack(spacing: 8) {
                ProgressView().scaleEffect(0.85)
                PlumShimmerLabel("正在执行 Noise_XX 端到端握手…")
                    .font(.footnote.weight(.medium))
            }
            .padding(.top, 4)
            Spacer()
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("连接设备")
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - SAS 6-Digit Verification

    private func sasVerificationView(code: String) -> some View {
        let grouped = formatGroupedSas(code)

        return VStack(spacing: 24) {
            Spacer()
            VStack(spacing: 12) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.system(size: 42))
                    .foregroundStyle(PlumColors.brand)
                Text("核对两端确认码")
                    .font(.title2.weight(.bold))
                    .foregroundStyle(PlumColors.textPrimary)
                Text("确认数字一致后，在电脑端批准本次配对。")
                    .font(.subheadline)
                    .foregroundStyle(PlumColors.textSecondary)
            }

            Text(grouped)
                .font(.system(size: 44, weight: .bold, design: .monospaced))
                .tracking(3)
                .foregroundStyle(PlumColors.textPrimary)
                .padding(.vertical, 20)
                .padding(.horizontal, 28)
                .background(PlumColors.surfacePaper, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                        .strokeBorder(PlumColors.brand.opacity(0.35), lineWidth: 1.5)
                )

            if let invite = parsedInvite {
                VStack(spacing: 6) {
                    Text("邀请编号 \(invite.inviteId)")
                        .font(.caption.monospaced())
                        .foregroundStyle(PlumColors.textSecondary)
                    Text("mgs mobile approve \(invite.inviteId)")
                        .font(.caption.monospaced())
                        .foregroundStyle(PlumColors.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PlumColors.surfaceSunken, in: Capsule())
                        .textSelection(.enabled)
                }
            }

            HStack(spacing: 8) {
                ProgressView().scaleEffect(0.85)
                PlumShimmerLabel("等待电脑批准…")
                    .font(.footnote.weight(.medium))
            }
            .padding(.top, 8)
            Spacer()
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("安全核验")
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - Expired Invite Recovery

    private var inviteExpiredView: some View {
        VStack(spacing: 20) {
            Spacer()
            PlumEmptyView(
                icon: "qrcode.viewfinder",
                title: "配对邀请已失效",
                subtitle: errorText ?? "一次性配对二维码已过期或已被使用，请在电脑重新运行 mgs mobile pair。",
                actionTitle: "重新扫码"
            ) {
                parsedInvite = nil
                uriText = ""
                errorText = nil
                isInviteExpiredError = false
                isPairing = false
                showManualPaste = !QRCodeScannerView.isCameraScanningAvailable
            }
            Spacer()
        }
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("邀请已失效")
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - Pairing Handshake

    private func startPairing() {
        errorText = nil
        isInviteExpiredError = false
        let invite: ParsedPairingURI
        do {
            invite = try parsedInvite ?? ParsedPairingURI.parse(uriText)
            parsedInvite = invite
        } catch {
            PlumHaptics.error()
            errorText = error.localizedDescription
            return
        }

        isPairing = true
        let deviceName = UIDevice.current.name
        let token = relayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let client = NoisePairingClient(
            invite: invite,
            clientKeys: store.sessions.clientKeys,
            clientName: deviceName,
            relayToken: token.isEmpty ? nil : token
        )

        Task {
            do {
                for try await step in client.pairStream() {
                    switch step {
                    case .sasReady(let code):
                        self.sasCode = code
                        PlumHaptics.soft()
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
                        store.addPairedRuntime(record)
                        dismiss()
                    }
                }
            } catch let err as TransportError {
                sasCode = nil
                isPairing = false
                PlumHaptics.error()
                if let code = err.serverCode, code == "conflict" || code == "not_found" {
                    isInviteExpiredError = true
                }
                errorText = err.localizedDescription
            } catch {
                sasCode = nil
                isPairing = false
                PlumHaptics.error()
                errorText = error.localizedDescription
            }
        }
    }

    private func formatGroupedSas(_ raw: String) -> String {
        let digits = raw.filter(\.isNumber)
        guard digits.count == 6 else { return formatSasCode(raw) }
        return "\(digits.prefix(3)) · \(digits.suffix(3))"
    }

    private func setTorch(_ on: Bool) {
        guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
        try? device.lockForConfiguration()
        device.torchMode = on ? .on : .off
        device.unlockForConfiguration()
    }
}
