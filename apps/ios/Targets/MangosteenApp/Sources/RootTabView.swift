import MangosteenDesignSystem
import MangosteenProtocol
import MangosteenTransport
import SwiftUI

struct RootTabView: View {
    @Bindable var appModel: AppModel
    @State private var showPairingSheet = false
    @State private var inboxFilter = 0

    var body: some View {
        let merged = appModel.unifiedInbox

        TabView(selection: $appModel.selectedTab) {
            Tab("收件箱", systemImage: "tray.fill", value: AppModel.TopTab.inbox) {
                InboxTabView(appModel: appModel, merged: merged, filter: $inboxFilter, onAddDevice: { showPairingSheet = true })
            }
            .badge(merged.onlineBadgeCount)

            Tab("项目", systemImage: "folder.fill", value: AppModel.TopTab.projects) {
                ProjectsTabView(appModel: appModel)
            }

            Tab("设备", systemImage: "desktopcomputer", value: AppModel.TopTab.devices) {
                DevicesTabView(appModel: appModel, onAddDevice: { showPairingSheet = true })
            }

            Tab("设置", systemImage: "gearshape.fill", value: AppModel.TopTab.settings) {
                SettingsTabView(appModel: appModel)
            }
        }
        .tint(PlumColors.brand)
        .sheet(isPresented: $showPairingSheet) {
            PairingFlowSheet(appModel: appModel)
        }
        .sheet(item: Binding(
            get: { appModel.activePairingInvite.map { IdentifiableInvite(invite: $0) } },
            set: { if $0 == nil { appModel.activePairingInvite = nil } }
        )) { wrapped in
            PairingFlowSheet(appModel: appModel, initialInvite: wrapped.invite)
        }
        .overlay(alignment: .bottom) {
            if let toast = appModel.toastMessage {
                Text(toast)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(PlumColors.paper)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(PlumColors.textPrimary)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .padding(.bottom, 76)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
    }
}

private struct IdentifiableInvite: Identifiable {
    var id: String { invite.inviteId }
    let invite: ParsedPairingURI
}

private struct InboxTabView: View {
    let appModel: AppModel
    let merged: (attention: [UnifiedInboxEntry], running: [UnifiedInboxEntry], onlineBadgeCount: Int)
    @Binding var filter: Int
    let onAddDevice: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let banner = appModel.pendingDeepLinkBanner {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text(banner).font(.footnote)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PlumColors.brandSoft)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }

                    Picker("筛选", selection: $filter) {
                        Text("全部").tag(0)
                        Text("待处理 \(merged.attention.count)").tag(1)
                        Text("运行中 \(merged.running.count)").tag(2)
                    }
                    .pickerStyle(.segmented)

                    if appModel.pairedRuntimes.isEmpty {
                        PlumCard {
                            VStack(spacing: 12) {
                                MangosteenFlowerMark(size: 56)
                                Text("先配对一台开发设备")
                                    .font(.headline)
                                Text("在 Ubuntu / WSL / Mac 上运行 `mgs mobile pair`，即可零账号、端到端加密直连。")
                                    .font(.footnote)
                                    .foregroundStyle(PlumColors.textMuted)
                                    .multilineTextAlignment(.center)
                                Button("配对第一台设备", action: onAddDevice)
                                    .buttonStyle(.borderedProminent)
                                    .tint(PlumColors.brand)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(24)
                        }
                    } else {
                        if filter != 2, let hero = merged.attention.first {
                            Text("需要你处理")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PlumColors.textMuted)
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Label(statusLabel(hero.derivedStatus), systemImage: "checkmark.shield")
                                        .font(.caption.weight(.semibold))
                                    Spacer()
                                    Text(hero.isRuntimeOnline ? "在线" : "离线缓存")
                                        .font(.caption2)
                                        .opacity(0.85)
                                }
                                Text(hero.task.title)
                                    .font(.title3.bold())
                                Text("\(hero.projectName) · \(hero.runtimeName)")
                                    .font(.footnote)
                                    .opacity(0.9)
                            }
                            .foregroundStyle(.white)
                            .padding(18)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PlumColors.heroGradient)
                            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))

                            if merged.attention.count > 1 {
                                PlumCard {
                                    VStack(spacing: 0) {
                                        ForEach(merged.attention.dropFirst()) { item in
                                            InboxRowView(entry: item)
                                        }
                                    }
                                }
                            }
                        }

                        if filter != 1 && !merged.running.isEmpty {
                            Text("运行中")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PlumColors.textMuted)
                            PlumCard {
                                VStack(spacing: 0) {
                                    ForEach(merged.running) { item in
                                        InboxRowView(entry: item)
                                    }
                                }
                            }
                        }

                        if !appModel.localDrafts.isEmpty {
                            Text("本机待确认草稿")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PlumColors.textMuted)
                            PlumCard {
                                VStack(alignment: .leading, spacing: 8) {
                                    ForEach(appModel.localDrafts, id: \.self) { draft in
                                        Text(draft)
                                            .font(.subheadline)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                }
                                .padding()
                            }
                        }
                    }
                }
                .padding()
            }
            .background(PlumColors.canvas.ignoresSafeArea())
            .navigationTitle("收件箱")
            .refreshable {
                for rt in appModel.pairedRuntimes {
                    await appModel.refreshSnapshot(runtimeId: rt.runtimeId)
                }
            }
        }
    }

    private func statusLabel(_ status: TaskDerivedStatus) -> String {
        switch status {
        case .needsAttention: return "等待你确认"
        case .checksFailed: return "检查失败"
        case .reviewConcern: return "审查建议"
        case .readyToDeliver: return "可交付"
        case .running: return "正在执行"
        case .idle: return "空闲"
        case .closed: return "已结束"
        }
    }
}

private struct InboxRowView: View {
    let entry: UnifiedInboxEntry

    var body: some View {
        HStack(spacing: 12) {
            Circle()
                .fill(entry.isRuntimeOnline ? PlumColors.brand : PlumColors.textMuted)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 3) {
                Text(entry.task.title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(PlumColors.textPrimary)
                Text("\(entry.projectName) · \(entry.runtimeName)")
                    .font(.caption)
                    .foregroundStyle(PlumColors.textMuted)
            }
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }
}

private struct ProjectsTabView: View {
    let appModel: AppModel
    @State private var searchText = ""

    var body: some View {
        NavigationStack {
            List {
                ForEach(appModel.pairedRuntimes) { rt in
                    if let snap = appModel.snapshotsByRuntime[rt.runtimeId] {
                        let filtered = snap.projects.filter {
                            searchText.isEmpty ||
                            $0.name.localizedCaseInsensitiveContains(searchText) ||
                            rt.displayName.localizedCaseInsensitiveContains(searchText)
                        }
                        if !filtered.isEmpty {
                            Section(rt.displayName) {
                                ForEach(filtered, id: \.id) { proj in
                                    HStack {
                                        Label(proj.name, systemImage: "folder")
                                        Spacer()
                                        Text("\(proj.openCount) 项")
                                            .font(.caption)
                                            .foregroundStyle(PlumColors.textMuted)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $searchText, prompt: "项目、任务或设备")
            .navigationTitle("项目")
        }
    }
}

private struct DevicesTabView: View {
    let appModel: AppModel
    let onAddDevice: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Section("已配对设备") {
                    if appModel.pairedRuntimes.isEmpty {
                        Text("还没有配对设备")
                            .foregroundStyle(PlumColors.textMuted)
                    }
                    ForEach(appModel.pairedRuntimes) { rt in
                        let st = appModel.connectionStates[rt.runtimeId] ?? .offline(reason: nil)
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(rt.displayName).font(.headline)
                                Text(describeState(st))
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                                Text("指纹：\(rt.fingerprint)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                            Spacer()
                            Button("重连") {
                                appModel.connectRuntime(rt)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .swipeActions(edge: .trailing) {
                            Button("移除", role: .destructive) {
                                appModel.removePairedRuntime(runtimeId: rt.runtimeId)
                            }
                        }
                    }
                }
            }
            .navigationTitle("我的设备")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button(action: onAddDevice) {
                        Image(systemName: "qrcode.viewfinder")
                    }
                }
            }
        }
    }

    private func describeState(_ state: TransportConnectionState) -> String {
        switch state {
        case .connecting: return "正在连接…"
        case .online(let route, let rtt):
            return rtt.map { "\(route.rawValue) · \($0) ms" } ?? route.rawValue
        case .offline(let reason):
            return reason.map { "离线 · \($0)" } ?? "离线"
        case .revoked:
            return "访问已被电脑撤销"
        }
    }
}

private struct SettingsTabView: View {
    @Bindable var appModel: AppModel

    var body: some View {
        NavigationStack {
            List {
                Section("隐私与安全") {
                    Toggle("打开时验证 Face ID", isOn: $appModel.requireFaceIDOnOpen)
                    Button("清除本机缓存（保留草稿与配对）", role: .destructive) {
                        appModel.clearCachePreservingDrafts()
                    }
                }
                Section("关于") {
                    LabeledContent("版本", value: "0.1.0 (Phase 0 PoC)")
                    LabeledContent("传输协议", value: "Noise_XX / Noise_IK (AES-256-GCM)")
                    LabeledContent("推送通道", value: "自建 Bark E2EE + mangosteen://")
                }
            }
            .navigationTitle("设置")
        }
    }
}
