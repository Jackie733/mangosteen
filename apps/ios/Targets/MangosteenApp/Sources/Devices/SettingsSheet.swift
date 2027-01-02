import MangosteenCrypto
import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Clean Apple Inset Grouped Settings sheet (replaces legacy Settings tab).
struct SettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: WorkspaceStore
    @State private var showClearConfirm = false

    var body: some View {
        NavigationStack {
            Form {
                Section("外观") {
                    Picker("主题模式", selection: $store.themeMode) {
                        ForEach(PlumThemeMode.allCases) { mode in
                            Text(mode.title).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                Section("推送与安全") {
                    NavigationLink {
                        BarkNotificationsView(store: store)
                    } label: {
                        Label("推送通知（自建 Bark）", systemImage: "bell.badge")
                    }

                    Toggle("打开应用时要求 Face ID", isOn: $store.requireFaceIDOnOpen)
                        .tint(PlumColors.brand)
                    Toggle("审批与交付前要求 Face ID", isOn: $store.requireFaceIDForSensitiveActions)
                        .tint(PlumColors.brand)
                }

                Section {
                    Toggle("离线缓存最近查看的对话", isOn: $store.cacheRecentConversations)
                        .tint(PlumColors.brand)
                    Button(role: .destructive) {
                        showClearConfirm = true
                    } label: {
                        Label("清除本地缓存", systemImage: "trash")
                    }
                } header: {
                    Text("本地存储")
                } footer: {
                    Text("清除缓存不会删除本机草稿与已配对设备密钥。")
                }

                Section("边界与身份") {
                    NavigationLink {
                        SecurityBoundaryView()
                    } label: {
                        Label("移动端安全边界说明", systemImage: "shield.lefthalf.filled")
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("本机端到端公钥指纹")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textSecondary)
                        Text(formatPublicKeyFingerprint(store.sessions.clientKeys.publicKey))
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .confirmationDialog("清除所有本地缓存？", isPresented: $showClearConfirm, titleVisibility: .visible) {
                Button("清除缓存", role: .destructive) {
                    store.clearCachePreservingDrafts()
                    PlumHaptics.light()
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("本机待确认草稿与已配对设备将完整保留。")
            }
        }
    }
}

/// Self-hosted Bark desensitized push notification configuration view.
struct BarkNotificationsView: View {
    let store: WorkspaceStore
    @State private var selectedRuntimeId = ""
    @State private var prefs: MobileNotificationPrefsResponse? = nil
    @State private var categories = MobileNotificationCategories()
    @State private var isLoading = false
    @State private var statusMessage: String? = nil

    var body: some View {
        Form {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        MangosteenMark(size: 20)
                        Text("Mangosteen")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PlumColors.textSecondary)
                        Spacer()
                        Text("刚刚")
                            .font(.caption2)
                            .foregroundStyle(PlumColors.textTertiary)
                    }
                    Text("有一项任务待你确认")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                    Text("请打开 Mangosteen 查看详情并核验操作。")
                        .font(.caption)
                        .foregroundStyle(PlumColors.textSecondary)
                }
                .padding(.vertical, 4)
            } header: {
                Text("锁屏通知脱敏预览")
            } footer: {
                Text("锁屏推送不包含项目名、命令或代码片段。")
            }

            if store.sessions.pairedRuntimes.isEmpty {
                Section {
                    Text("配对设备后可同步调整电脑端推送类别。")
                        .font(.footnote)
                        .foregroundStyle(PlumColors.textSecondary)
                }
            } else {
                Section("设备推送策略") {
                    if store.sessions.pairedRuntimes.count > 1 {
                        Picker("配置设备", selection: $selectedRuntimeId) {
                            ForEach(store.sessions.pairedRuntimes) { rt in
                                Text(rt.displayName).tag(rt.runtimeId)
                            }
                        }
                    }

                    if isLoading {
                        ProgressView()
                    } else if let prefs {
                        HStack {
                            Text("Bark 推送服务")
                            Spacer()
                            PlumBadge(
                                prefs.barkConfigured ? (prefs.barkEncrypted ? "已加密启用" : "已启用") : "未配置",
                                tone: prefs.barkConfigured ? .success : .muted
                            )
                        }

                        if prefs.barkConfigured {
                            Toggle("待审批与 Agent 提问", isOn: $categories.approval).tint(PlumColors.brand)
                            Toggle("运行失败与检查告警", isOn: $categories.failure).tint(PlumColors.brand)
                            Toggle("任务完成提醒", isOn: $categories.finished).tint(PlumColors.brand)

                            Button("保存推送偏好") {
                                Task { await savePrefs() }
                            }
                            .font(.body.weight(.semibold))
                            .foregroundStyle(PlumColors.brand)
                        } else {
                            Text("在电脑运行 mgs mobile bark set 即可免费开启推送。")
                                .font(.caption)
                                .foregroundStyle(PlumColors.textSecondary)
                        }
                    } else if let statusMessage {
                        Text(statusMessage)
                            .font(.caption)
                            .foregroundStyle(PlumColors.textSecondary)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("推送通知")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if selectedRuntimeId.isEmpty {
                selectedRuntimeId = store.sessions.pairedRuntimes.first?.runtimeId ?? ""
            }
        }
        .task(id: selectedRuntimeId) {
            await loadPrefs()
        }
    }

    private func loadPrefs() async {
        guard !selectedRuntimeId.isEmpty else { return }
        guard store.sessions.isOnline(selectedRuntimeId) else {
            prefs = nil
            statusMessage = "该设备当前离线，上线后可调整通知配置。"
            return
        }
        isLoading = true
        statusMessage = nil
        do {
            let res = try await store.fetchNotificationPrefs(runtimeId: selectedRuntimeId)
            prefs = res
            categories = res.categories
        } catch {
            statusMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func savePrefs() async {
        do {
            let updated = try await store.updateNotificationPrefs(runtimeId: selectedRuntimeId, categories: categories)
            prefs = updated
            categories = updated.categories
            PlumHaptics.success()
            store.showBanner("已同步推送偏好", isError: false)
        } catch {
            PlumHaptics.error()
            store.showBanner(error.localizedDescription, isError: true)
        }
    }
}

/// Concise security boundary explanation (why interactive PTY remains desktop-only).
struct SecurityBoundaryView: View {
    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text("交互式终端保留在电脑端")
                        .font(.headline)
                        .foregroundStyle(PlumColors.textPrimary)
                    Text("为避免移动设备丢失或误触导致主机提权，服务端在协议层严格禁止移动端访问交互式终端、MCP 管理与宿主机目录浏览。")
                        .font(.subheadline)
                        .foregroundStyle(PlumColors.textSecondary)
                        .lineSpacing(3)
                }
                .padding(.vertical, 6)
            }

            Section("iPhone 上可安全完成") {
                Label("审阅方案、代码 Diff、检查日志与异构模型审查", systemImage: "doc.text.magnifyingglass")
                Label("通过对话、排队、插话与 /ask 会诊指挥 Agent", systemImage: "bubble.left.and.bubble.right")
                Label("在 Face ID 保护下审批敏感操作与确认交付", systemImage: "faceid")
                Label("只读浏览项目文件与受控沙箱预览状态", systemImage: "folder")
            }
            .font(.subheadline)
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(PlumColors.surfaceNavigator.ignoresSafeArea())
        .navigationTitle("安全边界")
        .navigationBarTitleDisplayMode(.inline)
    }
}
