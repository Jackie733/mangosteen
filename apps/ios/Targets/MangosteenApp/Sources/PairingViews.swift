import MangosteenCrypto
import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI
import UIKit

struct PairingFlowSheet: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    @State var uriText: String
    @State private var relayToken: String = ""
    @State private var sasCode: String?
    @State private var errorText: String?
    @State private var isPairing = false
    @State private var parsedInvite: ParsedPairingURI?

    init(appModel: AppModel, initialInvite: ParsedPairingURI? = nil) {
        self.appModel = appModel
        self._uriText = State(initialValue: "")
        self._parsedInvite = State(initialValue: initialInvite)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    if let sasCode {
                        VStack(spacing: 12) {
                            Image(systemName: "desktopcomputer")
                                .font(.system(size: 36))
                                .foregroundStyle(PlumColors.brand)
                            Text("请核对电脑与手机上的确认码")
                                .font(.headline)
                            Text(formatSasCode(sasCode))
                                .font(.system(size: 36, weight: .bold, design: .monospaced))
                                .tracking(4)
                                .padding(.vertical, 12)
                                .frame(maxWidth: .infinity)
                                .background(PlumColors.paper)
                                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                            Text("在电脑端执行 `mgs mobile approve \(parsedInvite?.inviteId ?? "")` 或在桌面端点击「批准此 iPhone」。")
                                .font(.footnote)
                                .foregroundStyle(PlumColors.textMuted)
                                .multilineTextAlignment(.center)
                            ProgressView("等待开发设备确认…")
                                .padding(.top, 8)
                        }
                        .padding()
                    } else {
                        PlumCard {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("粘贴配对链接")
                                    .font(.headline)
                                Text("在开发设备运行 `mgs mobile pair` 获取一次性配对链接（mangosteen://pair#...）。应用不会自动读取剪贴板。")
                                    .font(.footnote)
                                    .foregroundStyle(PlumColors.textMuted)
                                TextField("mangosteen://pair#v=1&...", text: $uriText, axis: .vertical)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .font(.system(.footnote, design: .monospaced))
                                    .padding(10)
                                    .background(PlumColors.sunken)
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                TextField("可选：盲中继访问令牌（RELAY_TOKEN）", text: $relayToken)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .font(.footnote)
                                    .padding(10)
                                    .background(PlumColors.sunken)
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                            .padding()
                        }

                        if let errorText {
                            Text(errorText)
                                .font(.footnote)
                                .foregroundStyle(PlumColors.statusDanger)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        Button {
                            startPairing()
                        } label: {
                            HStack {
                                if isPairing { ProgressView().tint(PlumColors.brandOnSolid) }
                                Text(isPairing ? "正在建立加密握手…" : "开始配对")
                                    .fontWeight(.semibold)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(PlumColors.brand)
                            .foregroundStyle(PlumColors.brandOnSolid)
                            .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
                        }
                        .disabled(isPairing || (parsedInvite == nil && uriText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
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

    private func startPairing() {
        errorText = nil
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
            } catch {
                errorText = error.localizedDescription
                sasCode = nil
                isPairing = false
            }
        }
    }
}
