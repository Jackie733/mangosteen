import MangosteenCrypto
import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI

/// Half/Full glass sheet invoked from the top-left Device Scope Pill on HomeView.
/// Replaces the legacy bottom "Devices" tab with an instant global runtime switcher.
struct DeviceSwitcherSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore

    var body: some View {
        NavigationStack {
            List {
                if store.sessions.pairedRuntimes.count > 1 {
                    Section {
                        Button {
                            PlumHaptics.selection()
                            store.selectedRuntimeId = nil
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "square.grid.2x2")
                                    .foregroundStyle(PlumColors.brand)
                                    .frame(width: 22)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("全部设备")
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Text("\(store.sessions.onlineCount) / \(store.sessions.pairedRuntimes.count) 台在线")
                                        .font(.caption)
                                        .foregroundStyle(PlumColors.textSecondary)
                                }
                                Spacer()
                                if store.selectedRuntimeId == nil {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PlumColors.brand)
                                }
                            }
                        }
                        .listRowBackground(PlumColors.surfacePaper)
                    }
                }

                Section {
                    if store.sessions.pairedRuntimes.isEmpty {
                        PlumEmptyView(
                            icon: "desktopcomputer",
                            title: "尚未配对开发设备",
                            subtitle: "在电脑运行 mgs mobile pair，扫码即可完成端到端加密配对。"
                        )
                        .listRowBackground(Color.clear)
                    } else {
                        ForEach(store.sessions.pairedRuntimes) { rt in
                            let st = store.sessions.state(for: rt.runtimeId)
                            let isSelected = store.selectedRuntimeId == rt.runtimeId
                            HStack(spacing: 12) {
                                Button {
                                    PlumHaptics.selection()
                                    store.selectedRuntimeId = rt.runtimeId
                                    dismiss()
                                } label: {
                                    HStack(spacing: 12) {
                                        Circle()
                                            .fill(dotColor(st))
                                            .frame(width: 8, height: 8)
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(rt.displayName)
                                                .font(.body.weight(.medium))
                                                .foregroundStyle(PlumColors.textPrimary)
                                            Text(subtitle(st, record: rt))
                                                .font(.caption)
                                                .foregroundStyle(st.isRevoked ? PlumColors.danger.text : PlumColors.textSecondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        if isSelected {
                                            Image(systemName: "checkmark")
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(PlumColors.brand)
                                        }
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button {
                                    dismiss()
                                    if case .revoked(let reason) = st {
                                        store.navigationPath.append(AppRoute.deviceRevoked(runtimeId: rt.runtimeId, reason: reason))
                                    } else {
                                        store.navigationPath.append(AppRoute.deviceDetail(runtimeId: rt.runtimeId))
                                    }
                                } label: {
                                    Image(systemName: "info.circle")
                                        .font(.body)
                                        .foregroundStyle(PlumColors.textTertiary)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("设备详情")
                            }
                            .listRowBackground(PlumColors.surfacePaper)
                        }
                    }
                } header: {
                    HStack {
                        Text("已配对电脑")
                        Spacer()
                        Text(store.sessions.networkInterface.rawValue)
                            .font(.caption2)
                            .foregroundStyle(PlumColors.textTertiary)
                    }
                }

                Section {
                    Button {
                        PlumHaptics.soft()
                        dismiss()
                        store.activePairingInvite = nil
                        store.showPairingSheet = true
                    } label: {
                        Label("扫码配对新电脑", systemImage: "qrcode.viewfinder")
                            .font(.body.weight(.medium))
                            .foregroundStyle(PlumColors.brand)
                    }
                    .listRowBackground(PlumColors.surfacePaper)

                    if !store.sessions.offlineRuntimes.isEmpty {
                        Button {
                            PlumHaptics.selection()
                            store.sessions.reconnectOfflineRuntimes()
                        } label: {
                            Label("重连离线设备", systemImage: "arrow.clockwise")
                                .foregroundStyle(PlumColors.textPrimary)
                        }
                        .listRowBackground(PlumColors.surfacePaper)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("开发设备")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }

    private func dotColor(_ st: TransportConnectionState) -> Color {
        switch st {
        case .online: return PlumColors.success.raw
        case .connecting: return PlumColors.info.raw
        case .revoked: return PlumColors.danger.raw
        case .offline: return PlumColors.textTertiary
        }
    }

    private func subtitle(_ st: TransportConnectionState, record: PairedRuntimeRecord) -> String {
        switch st {
        case .online(let route, let rtt):
            return rtt.map { "\(route.rawValue) · \($0)ms" } ?? "\(route.rawValue) · 端到端加密"
        case .connecting:
            return "正在建立加密连接…"
        case .revoked(let reason):
            return "已撤销：\(reason)"
        case .offline(let reason):
            return reason ?? (record.lastSyncedAt.map { "上次同步 \($0.formatted(date: .omitted, time: .shortened))" } ?? "当前离线")
        }
    }
}

/// Detailed device diagnostics, route preference, RTT ping, Noise fingerprint, and permissions.
struct DeviceDetailView: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let runtimeId: String

    @State private var isPinging = false
    @State private var latestPingMs: Int? = nil
    @State private var showRemoveConfirm = false

    private var record: PairedRuntimeRecord? {
        store.sessions.runtime(for: runtimeId)
    }

    private var state: TransportConnectionState {
        store.sessions.state(for: runtimeId)
    }

    var body: some View {
        Group {
            if let record {
                Form {
                    Section("连接通道") {
                        HStack {
                            Text("状态")
                            Spacer()
                            switch state {
                            case .online(let route, let rtt):
                                PlumBadge("\(route.rawValue) · \(latestPingMs ?? rtt ?? 0)ms", tone: .success)
                            case .connecting:
                                PlumBadge("连接中", tone: .info)
                            case .revoked:
                                PlumBadge("已撤销", tone: .danger)
                            case .offline:
                                PlumBadge("离线", tone: .muted)
                            }
                        }

                        if state.isOnline {
                            Button {
                                Task { await runPing() }
                            } label: {
                                Label(isPinging ? "测速中…" : "测试往返延迟 (RTT)", systemImage: "gauge.with.dots.needle.67percent")
                            }
                            .disabled(isPinging)
                        } else {
                            Button {
                                store.sessions.connectRuntime(record)
                            } label: {
                                Label("立即重连", systemImage: "arrow.clockwise")
                            }
                            NavigationLink(value: AppRoute.deviceOffline(runtimeId: runtimeId)) {
                                Label("离线排障与记录草稿", systemImage: "wifi.slash")
                            }
                        }
                    }

                    Section("连接策略") {
                        Picker("路由方式", selection: Binding(
                            get: { record.routePreference },
                            set: { next in
                                var copy = record
                                copy.routePreference = next
                                store.sessions.upsertRuntime(copy, connect: true)
                            }
                        )) {
                            Text("自动（局域网优先 + 加密中继）").tag(RoutePreference.automatic)
                            Text("仅局域网直连").tag(RoutePreference.lanOnly)
                        }
                        if let lan = store.sessions.discoveredLanByRuntimeId[runtimeId] ?? record.lanAddress {
                            LabeledContent("局域网地址", value: lan)
                        }
                        if let relay = record.relayUrl, !relay.isEmpty {
                            LabeledContent("自建中继", value: relay)
                        }
                    }

                    Section("加密身份") {
                        LabeledContent("设备编号", value: String(record.runtimeId.prefix(16)))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("公钥指纹")
                                .font(.caption)
                                .foregroundStyle(PlumColors.textSecondary)
                            Text(record.fingerprint)
                                .font(.caption.monospaced())
                                .textSelection(.enabled)
                        }
                    }

                    Section("权限范围") {
                        HStack {
                            Text("项目范围")
                            Spacer()
                            Text(record.policy.projectScope == .all ? "全部项目" : "仅 \(record.policy.allowedProjectIds.count) 个白名单项目")
                                .font(.footnote)
                                .foregroundStyle(PlumColors.textSecondary)
                        }
                        permissionRow("对话与追问", enabled: record.policy.canChat)
                        permissionRow("审批与回答", enabled: record.policy.canElicit)
                        permissionRow("代码交付（PR / 合入）", enabled: record.policy.canDeliver)
                        permissionRow("交互式终端", enabled: false)
                    }

                    Section {
                        Button(role: .destructive) {
                            showRemoveConfirm = true
                        } label: {
                            Label("移除此设备并清除本机缓存", systemImage: "trash")
                        }
                    }
                }
                .scrollContentBackground(.hidden)
                .background(PlumColors.surfaceNavigator.ignoresSafeArea())
                .navigationTitle(record.displayName)
                .navigationBarTitleDisplayMode(.inline)
                .confirmationDialog("移除 \(record.displayName)？", isPresented: $showRemoveConfirm, titleVisibility: .visible) {
                    Button("移除设备", role: .destructive) {
                        store.removePairedRuntime(runtimeId: runtimeId)
                        PlumHaptics.warning()
                        dismiss()
                    }
                    Button("取消", role: .cancel) {}
                } message: {
                    Text("将断开连接并清除该设备在本机的缓存与草稿，不影响电脑端任务。")
                }
            } else {
                PlumEmptyView(icon: "desktopcomputer", title: "设备已移除", subtitle: "该开发设备已不在列表中。")
            }
        }
    }

    private func permissionRow(_ title: String, enabled: Bool) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(enabled ? "已允许" : "未开启")
                .font(.footnote)
                .foregroundStyle(enabled ? PlumColors.success.text : PlumColors.textTertiary)
        }
    }

    private func runPing() async {
        isPinging = true
        defer { isPinging = false }
        if let ms = try? await store.sessions.pingRuntime(runtimeId: runtimeId) {
            latestPingMs = ms
            PlumHaptics.light()
        } else {
            PlumHaptics.error()
            store.showBanner("测速失败，连接可能已断开", isError: true)
        }
    }
}

/// Offline recovery & safe draft capture screen.
struct DeviceOfflineView: View {
    let store: WorkspaceStore
    let runtimeId: String
    @State private var draftInput = ""

    private var record: PairedRuntimeRecord? {
        store.sessions.runtime(for: runtimeId)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                PlumEmptyView(
                    icon: "wifi.slash",
                    title: "\(record?.displayName ?? "开发电脑")当前离线",
                    subtitle: "请确认电脑未休眠且 Hub 正在运行（mgs status），或检查自建中继连通性。",
                    actionTitle: record != nil ? "重试连接" : nil
                ) {
                    if let record {
                        store.sessions.connectRuntime(record)
                        PlumHaptics.soft()
                    }
                }

                PlumInsetGroup {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("离线记录待确认草稿")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PlumColors.textPrimary)
                        TextField("写下后续任务，上线后需手动确认发送…", text: $draftInput, axis: .vertical)
                            .lineLimit(3...8)
                            .padding(12)
                            .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        PlumSecondaryButton("存入草稿箱", systemImage: "tray.and.arrow.down", tone: .brand) {
                            store.saveQuickDraft(draftInput)
                            draftInput = ""
                            PlumHaptics.success()
                        }
                        .disabled(draftInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .padding(16)
                }
            }
            .padding(PlumSpacing.lg)
        }
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("设备离线")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Access revoked recovery screen.
struct DeviceRevokedView: View {
    @Environment(\.dismiss) private var dismiss
    let store: WorkspaceStore
    let runtimeId: String
    let reason: String

    var body: some View {
        VStack(spacing: 20) {
            Spacer()
            PlumEmptyView(
                icon: "hand.raised.slash",
                title: "电脑已撤销访问权限",
                subtitle: "\(reason)。本机已停止同步并清除该设备缓存，如需恢复请在电脑重新生成配对二维码。"
            )
            VStack(spacing: 12) {
                PlumPrimaryButton("重新扫码配对", systemImage: "qrcode.viewfinder") {
                    store.removePairedRuntime(runtimeId: runtimeId)
                    store.showPairingSheet = true
                    dismiss()
                }
                PlumSecondaryButton("仅移除设备", tone: .danger) {
                    store.removePairedRuntime(runtimeId: runtimeId)
                    dismiss()
                }
            }
            .padding(.horizontal, 24)
            Spacer()
        }
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("访问已撤销")
        .navigationBarTitleDisplayMode(.inline)
    }
}
