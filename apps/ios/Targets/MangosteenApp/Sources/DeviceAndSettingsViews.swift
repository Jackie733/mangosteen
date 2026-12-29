import MangosteenCrypto
import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI

/// Screen #17: Paired Development Devices list with live connection route & RTT status.
struct DevicesTabView: View {
    let appModel: AppModel

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 16) {
                HStack {
                    Label("当前网络：\(appModel.networkInterface.rawValue)", systemImage: "network")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                    Spacer()
                    if !appModel.discoveredLanByRuntimeId.isEmpty {
                        PlumStatusTag("局域网发现 \(appModel.discoveredLanByRuntimeId.count) 台", tone: .good)
                    }
                }
                .padding(.horizontal, 4)

                if appModel.pairedRuntimes.isEmpty {
                    PlumEmptyState(
                        icon: "desktopcomputer.and.macbook",
                        title: "尚未配对开发设备",
                        subtitle: "在 Ubuntu、WSL 或 macOS 终端运行 `mgs mobile pair`，再用 iPhone 扫码完成 Noise 端到端加密配对。",
                        actionTitle: "扫码配对设备"
                    ) {
                        appModel.showPairingSheet = true
                    }
                } else {
                    PlumCard {
                        VStack(spacing: 0) {
                            ForEach(Array(appModel.pairedRuntimes.enumerated()), id: \.element.id) { idx, rt in
                                let st = appModel.connectionStates[rt.runtimeId] ?? .offline(reason: nil)
                                let route: AppRoute = {
                                    switch st {
                                    case .revoked(let reason):
                                        return .deviceRevoked(runtimeId: rt.runtimeId, reason: reason)
                                    case .offline:
                                        return .deviceDetail(runtimeId: rt.runtimeId)
                                    default:
                                        return .deviceDetail(runtimeId: rt.runtimeId)
                                    }
                                }()

                                NavigationLink(value: route) {
                                    HStack(spacing: 12) {
                                        PlumGlyph(
                                            "desktopcomputer",
                                            tone: st.isOnline ? .good : (st.isRevoked ? .danger : .muted),
                                            size: 38
                                        )
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(rt.displayName)
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(PlumColors.textPrimary)
                                            Text(stateSubtitle(st, record: rt))
                                                .font(.caption)
                                                .foregroundStyle(st.isRevoked ? PlumColors.statusDanger : PlumColors.textMuted)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        statusPill(st)
                                        Image(systemName: "chevron.right")
                                            .font(.caption2)
                                            .foregroundStyle(PlumColors.textMuted)
                                    }
                                    .padding(14)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < appModel.pairedRuntimes.count - 1 {
                                    Divider().padding(.leading, 62)
                                }
                            }
                        }
                    }

                    PlumSoftButton("重新连接全部离线设备", systemImage: "arrow.clockwise", tone: .brand) {
                        appModel.reconnectOfflineRuntimes()
                    }
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("我的设备")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    appModel.activePairingInvite = nil
                    appModel.showPairingSheet = true
                } label: {
                    Label("配对新设备", systemImage: "qrcode.viewfinder")
                }
            }
        }
    }

    private func stateSubtitle(_ st: TransportConnectionState, record: PairedRuntimeRecord) -> String {
        switch st {
        case .online(let route, let rtt):
            return rtt.map { "\(route.rawValue) · \($0)ms · 端到端加密" } ?? "\(route.rawValue) · 端到端加密"
        case .connecting:
            return "正在建立 Noise_IK 加密会话…"
        case .revoked(let reason):
            return "访问已撤销：\(reason)"
        case .offline(let reason):
            return reason ?? (record.lastSyncedAt.map { "上次同步：\($0.formatted(date: .omitted, time: .shortened))" } ?? "当前离线")
        }
    }

    @ViewBuilder
    private func statusPill(_ st: TransportConnectionState) -> some View {
        switch st {
        case .online: PlumStatusTag("在线", tone: .good)
        case .connecting: PlumStatusTag("连接中", tone: .info)
        case .revoked: PlumStatusTag("已撤销", tone: .danger)
        case .offline: PlumStatusTag("离线", tone: .muted)
        }
    }
}

/// Screen #18: Device Detail (RTT ping, Noise fingerprint, route preference, permissions, remove).
struct DeviceDetailView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let runtimeId: String

    @State private var isPinging = false
    @State private var latestPingMs: Int? = nil
    @State private var showRemoveConfirm = false

    private var record: PairedRuntimeRecord? {
        appModel.runtime(for: runtimeId)
    }

    private var state: TransportConnectionState {
        appModel.connectionStates[runtimeId] ?? .offline(reason: nil)
    }

    var body: some View {
        Group {
            if let record {
                Form {
                    Section("连接状态与测速") {
                        HStack {
                            Text("当前状态")
                            Spacer()
                            switch state {
                            case .online(let route, let rtt):
                                PlumStatusTag("\(route.rawValue) · \(latestPingMs ?? rtt ?? 0)ms", tone: .good)
                            case .connecting:
                                PlumStatusTag("连接中", tone: .info)
                            case .revoked:
                                PlumStatusTag("访问已撤销", tone: .danger)
                            case .offline:
                                PlumStatusTag("离线", tone: .muted)
                            }
                        }

                        if state.isOnline {
                            Button {
                                Task { await runPing() }
                            } label: {
                                Label(isPinging ? "测速中…" : "测试端到端往返延迟 (RTT)", systemImage: "gauge.with.dots.needle.67percent")
                            }
                            .disabled(isPinging)
                        } else {
                            Button {
                                appModel.connectRuntime(record)
                            } label: {
                                Label("立即重试连接", systemImage: "arrow.clockwise")
                            }
                            NavigationLink(value: AppRoute.deviceOffline(runtimeId: runtimeId)) {
                                Label("查看离线排障与写离线草稿", systemImage: "wifi.slash")
                            }
                        }
                    }

                    Section("路由策略") {
                        Picker("连接方式", selection: Binding(
                            get: { record.routePreference },
                            set: { next in
                                var copy = record
                                copy.routePreference = next
                                appModel.updateRuntimeRecord(copy, reconnect: true)
                            }
                        )) {
                            Text("自动（局域网优先 + 加密中继）").tag(RoutePreference.automatic)
                            Text("仅局域网直连（禁用中继）").tag(RoutePreference.lanOnly)
                        }
                        if let lan = appModel.discoveredLanByRuntimeId[runtimeId] ?? record.lanAddress {
                            LabeledContent("局域网地址", value: lan)
                        }
                        if let relay = record.relayUrl, !relay.isEmpty {
                            LabeledContent("自建中继", value: relay)
                        }
                    }

                    Section("加密身份指纹") {
                        LabeledContent("设备 ID", value: String(record.runtimeId.prefix(16)))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Noise X25519 公钥指纹")
                                .font(.caption)
                                .foregroundStyle(PlumColors.textMuted)
                            Text(record.fingerprint)
                                .font(.caption.monospaced())
                                .textSelection(.enabled)
                        }
                    }

                    Section("授权边界（由电脑端下发）") {
                        capabilityRow("项目范围", value: record.policy.projectScope == .all ? "全部本地项目" : "仅 \(record.policy.allowedProjectIds.count) 个白名单项目")
                        capabilityRow("对话与追问", enabled: record.policy.canChat)
                        capabilityRow("审批与结构化提问", enabled: record.policy.canElicit)
                        capabilityRow("创建 PR / 交付合入", enabled: record.policy.canDeliver)
                        capabilityRow("交互式远程终端", enabled: false)
                    }

                    Section {
                        Button(role: .destructive) {
                            showRemoveConfirm = true
                        } label: {
                            Label("移除此开发设备并清理本地数据", systemImage: "trash")
                        }
                    }
                }
                .navigationTitle(record.displayName)
                .navigationBarTitleDisplayMode(.inline)
                .confirmationDialog("确认移除 \(record.displayName)？", isPresented: $showRemoveConfirm, titleVisibility: .visible) {
                    Button("移除设备", role: .destructive) {
                        appModel.removePairedRuntime(runtimeId: runtimeId)
                        dismiss()
                    }
                    Button("取消", role: .cancel) {}
                } message: {
                    Text("将断开连接并清除该设备在本机的全部缓存与草稿，不影响电脑端任务数据。")
                }
            } else {
                PlumEmptyState(icon: "desktopcomputer", title: "设备已移除", subtitle: "该开发设备已不在已配对列表中。")
                    .padding()
            }
        }
    }

    private func capabilityRow(_ title: String, enabled: Bool) -> some View {
        HStack {
            Text(title)
            Spacer()
            PlumStatusTag(enabled ? "已允许" : "禁止", tone: enabled ? .good : .muted)
        }
    }

    private func capabilityRow(_ title: String, value: String) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(value).font(.caption).foregroundStyle(PlumColors.textMuted)
        }
    }

    private func runPing() async {
        isPinging = true
        if let ms = try? await appModel.pingRuntime(runtimeId: runtimeId) {
            latestPingMs = ms
            appModel.showToast("端到端延迟 \(ms) ms")
        } else {
            appModel.showToast("测速失败，连接可能已断开")
        }
        isPinging = false
    }
}

/// Screen #23: Device Offline recovery screen + safe offline draft capture.
struct DeviceOfflineView: View {
    let appModel: AppModel
    let runtimeId: String
    @State private var draftInput = ""

    private var record: PairedRuntimeRecord? {
        appModel.runtime(for: runtimeId)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumCard {
                    VStack(spacing: 12) {
                        PlumGlyph("wifi.slash", tone: .warning, size: 50)
                        Text("\(record?.displayName ?? "开发设备") 当前离线")
                            .font(.title3.bold())
                        Text("请确认电脑未休眠、Mangosteen Hub 服务正在运行（`mgs status`），或检查自建中继连通性。")
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textMuted)
                            .multilineTextAlignment(.center)
                        if let record {
                            PlumPrimaryButton("重试连接", systemImage: "arrow.clockwise") {
                                appModel.connectRuntime(record)
                                appModel.showToast("正在尝试重新连接…")
                            }
                        }
                    }
                    .padding(20)
                }

                PlumCard {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("离线记录待确认草稿")
                            .font(.headline)
                        Text("写下的灵感或后续任务仅保存在本机 SQLite，设备恢复在线后不会自动执行，需你手动确认发送。")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textMuted)
                        TextEditor(text: $draftInput)
                            .frame(minHeight: 100)
                            .scrollContentBackground(.hidden)
                            .padding(10)
                            .background(PlumColors.sunken)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        PlumSoftButton("存入本机草稿箱", systemImage: "tray.and.arrow.down.fill", tone: .brand) {
                            appModel.saveQuickDraft(draftInput)
                            draftInput = ""
                        }
                        .disabled(draftInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .padding(16)
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("设备离线")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Screen #26: Access Revoked screen when desktop removes this iPhone's paired key.
struct DeviceRevokedView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let runtimeId: String
    let reason: String

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumCard {
                    VStack(spacing: 14) {
                        PlumGlyph("hand.raised.slash.fill", tone: .danger, size: 54)
                        Text("电脑已撤销此 iPhone 的访问权限")
                            .font(.title3.bold())
                            .multilineTextAlignment(.center)
                        Text(reason)
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textMuted)
                            .multilineTextAlignment(.center)
                        Text("为确保安全，本机已立即停止同步并清除该设备的本地缓存。如需恢复连接，请在电脑重新生成配对二维码。")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textMuted)
                            .multilineTextAlignment(.center)

                        PlumPrimaryButton("重新扫码配对", systemImage: "qrcode.viewfinder") {
                            appModel.removePairedRuntime(runtimeId: runtimeId)
                            appModel.showPairingSheet = true
                            dismiss()
                        }
                        PlumSoftButton("仅移除设备记录", tone: .danger) {
                            appModel.removePairedRuntime(runtimeId: runtimeId)
                            dismiss()
                        }
                    }
                    .padding(20)
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("访问已撤销")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Screen #19: Settings Tab hub.
struct SettingsTabView: View {
    let appModel: AppModel

    var body: some View {
        List {
            Section("偏好与安全") {
                NavigationLink(value: AppRoute.notificationsSettings) {
                    HStack(spacing: 12) {
                        PlumGlyph("bell.badge.fill", tone: .warning, size: 30)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("通知与自建 Bark 推送").font(.subheadline.weight(.medium))
                            Text("脱敏锁屏提醒 · 分类开关").font(.caption).foregroundStyle(PlumColors.textMuted)
                        }
                    }
                }
                NavigationLink(value: AppRoute.privacySettings) {
                    HStack(spacing: 12) {
                        PlumGlyph("faceid", tone: .brand, size: 30)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("隐私、Face ID 与本地缓存").font(.subheadline.weight(.medium))
                            Text("应用锁 · 对话缓存开关 · 清理缓存").font(.caption).foregroundStyle(PlumColors.textMuted)
                        }
                    }
                }
                NavigationLink(value: AppRoute.terminalBoundary) {
                    HStack(spacing: 12) {
                        PlumGlyph("terminal", tone: .muted, size: 30)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("安全边界与权限说明").font(.subheadline.weight(.medium))
                            Text("为什么交互式终端仅在电脑端提供").font(.caption).foregroundStyle(PlumColors.textMuted)
                        }
                    }
                }
            }

            Section("引导与关于") {
                Button {
                    appModel.showWelcomeSheet = true
                } label: {
                    Label("重新查看欢迎引导页", systemImage: "hand.wave")
                }
                LabeledContent("协议版本", value: "Mobile v1 · Noise_IK / XX")
                LabeledContent("加密套件", value: "X25519 + AES-256-GCM + SHA-256")
                LabeledContent("目标架构", value: "单 Target（免 $99 个人签名兼容）")
            }
        }
        .navigationTitle("设置")
    }
}

/// Screens #20 (Notifications & Self-hosted Bark preferences) + #21 (Desensitized Lockscreen Preview).
struct NotificationsSettingsView: View {
    let appModel: AppModel

    @State private var selectedRuntimeId: String = ""
    @State private var prefs: MobileNotificationPrefsResponse? = nil
    @State private var categories = MobileNotificationCategories()
    @State private var isLoading = false
    @State private var statusMessage: String? = nil

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                // Screen #21: Lockscreen Desensitized Notification Preview
                PlumSectionHeader("锁屏通知脱敏预览", trailing: "零敏感明文")
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        MangosteenFlowerMark(size: 22)
                        Text("Mangosteen · Bark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white.opacity(0.9))
                        Spacer()
                        Text("刚刚")
                            .font(.caption2)
                            .foregroundStyle(.white.opacity(0.75))
                    }
                    Text("有一项任务待你确认")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white)
                    Text("请打开 Mangosteen 查看详情并核验操作（不含项目名、命令或代码片段）。")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.85))
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PlumColors.heroGradient)
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))

                if appModel.pairedRuntimes.isEmpty {
                    PlumEmptyState(
                        icon: "bell.slash",
                        title: "尚未配对设备",
                        subtitle: "配对设备后，可同步调整电脑端自建 Bark 通知类别。"
                    )
                } else {
                    PlumCard {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text("选择配置设备").font(.subheadline.weight(.semibold))
                                Spacer()
                                Picker("设备", selection: $selectedRuntimeId) {
                                    ForEach(appModel.pairedRuntimes) { rt in
                                        Text(rt.displayName).tag(rt.runtimeId)
                                    }
                                }
                                .labelsHidden()
                            }

                            Divider()

                            if isLoading {
                                ProgressView("读取电脑端通知配置…")
                            } else if let prefs {
                                HStack {
                                    Text("自建 Bark 服务").font(.subheadline)
                                    Spacer()
                                    PlumStatusTag(
                                        prefs.barkConfigured ? (prefs.barkEncrypted ? "已启用 · AES-GCM 加密" : "已启用") : "未配置",
                                        tone: prefs.barkConfigured ? .good : .warning
                                    )
                                }

                                if !prefs.barkConfigured {
                                    Text("在电脑端运行 `mgs mobile bark set --url <你的Bark地址> --device-key <Key> --encrypt-key <32字节Base64>` 即可零费用开启 iOS 推送。")
                                        .font(.caption)
                                        .foregroundStyle(PlumColors.textMuted)
                                }

                                Divider()
                                Toggle("待审批与 Agent 提问提醒", isOn: $categories.approval)
                                    .tint(PlumColors.brand)
                                    .disabled(!prefs.barkConfigured)
                                Toggle("运行失败与检查告警", isOn: $categories.failure)
                                    .tint(PlumColors.brand)
                                    .disabled(!prefs.barkConfigured)
                                Toggle("任务全部完成通知", isOn: $categories.finished)
                                    .tint(PlumColors.brand)
                                    .disabled(!prefs.barkConfigured)

                                if prefs.barkConfigured {
                                    PlumPrimaryButton("保存通知偏好", systemImage: "checkmark") {
                                        Task { await savePrefs() }
                                    }
                                }
                            } else if let statusMessage {
                                Text(statusMessage)
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                        }
                        .padding(16)
                    }
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("通知与推送")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if selectedRuntimeId.isEmpty {
                selectedRuntimeId = appModel.pairedRuntimes.first?.runtimeId ?? ""
            }
        }
        .task(id: selectedRuntimeId) {
            await loadPrefs()
        }
    }

    private func loadPrefs() async {
        guard !selectedRuntimeId.isEmpty else { return }
        guard appModel.isRuntimeOnline(selectedRuntimeId) else {
            prefs = nil
            statusMessage = "该设备当前离线，上线后可查看和修改通知偏好。"
            return
        }
        isLoading = true
        statusMessage = nil
        do {
            let res = try await appModel.fetchNotificationPrefs(runtimeId: selectedRuntimeId)
            prefs = res
            categories = res.categories
        } catch {
            statusMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func savePrefs() async {
        do {
            let updated = try await appModel.updateNotificationPrefs(runtimeId: selectedRuntimeId, categories: categories)
            prefs = updated
            categories = updated.categories
            appModel.showToast("已同步保存通知偏好")
        } catch {
            appModel.showToast(error.localizedDescription)
        }
    }
}

/// Screen #22: Privacy, Face ID & Local Cache Controls.
struct PrivacySecurityView: View {
    let appModel: AppModel
    @State private var showClearConfirm = false

    var body: some View {
        @Bindable var model = appModel
        Form {
            Section("Face ID 生物识别保护") {
                Toggle("打开应用时要求 Face ID 解锁", isOn: $model.requireFaceIDOnOpen)
                    .tint(PlumColors.brand)
                Toggle("敏感审批与交付前要求 Face ID 确认", isOn: $model.requireFaceIDForSensitiveActions)
                    .tint(PlumColors.brand)
            }

            Section("离线与本地存储") {
                Toggle("缓存最近查看的对话详情（默认关闭）", isOn: $model.cacheRecentConversations)
                    .tint(PlumColors.brand)
                Text("开启后可在断网时阅读最近打开过的任务对话；关闭则仅缓存收件箱摘要，敏感对话离开后不落盘。")
                    .font(.caption)
                    .foregroundStyle(PlumColors.textMuted)
                Button(role: .destructive) {
                    showClearConfirm = true
                } label: {
                    Label("清除本地缓存（保留草稿与配对设备）", systemImage: "trash")
                }
            }

            Section("本机端到端身份公钥") {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Keychain X25519 指纹")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                    Text(formatPublicKeyFingerprint(appModel.clientKeys.publicKey))
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                }
            }
        }
        .navigationTitle("隐私与安全")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("确认清除所有离线快照与对话缓存？", isPresented: $showClearConfirm, titleVisibility: .visible) {
            Button("清除缓存", role: .destructive) {
                appModel.clearCachePreservingDrafts()
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("你的本地草稿与已配对设备密钥将完整保留。")
        }
    }
}
