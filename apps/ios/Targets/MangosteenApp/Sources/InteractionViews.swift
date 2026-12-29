import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// Screen #06: High-risk action / elicitation confirmation with pre-submit live state check
/// and optional Face ID re-authentication.
struct ApprovalConfirmationView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let runtimeId: String
    let item: PendingElicitationItem
    var onAlreadyResolved: ((RecentlyResolvedElicitation?) -> Void)?

    @State private var isSubmitting = false
    @State private var errorText: String? = nil

    private var runtimeName: String {
        appModel.runtime(for: runtimeId)?.displayName ?? runtimeId
    }

    private var projectId: String {
        item.projectId ?? "__general__"
    }

    private var projectName: String {
        appModel.projectName(runtimeId: runtimeId, projectId: projectId)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumCard {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(spacing: 10) {
                            PlumGlyph("exclamationmark.shield.fill", tone: .warning, size: 40)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("需要你的授权确认")
                                    .font(.headline)
                                    .foregroundStyle(PlumColors.textPrimary)
                                Text("\(runtimeName) · \(projectName)")
                                    .font(.caption)
                                    .foregroundStyle(PlumColors.textMuted)
                            }
                            Spacer()
                            PlumStatusTag("敏感操作", tone: .warning)
                        }

                        Divider()

                        Text(item.message)
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textPrimary)
                            .textSelection(.enabled)

                        if let url = item.url, !url.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("外部链接")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PlumColors.textMuted)
                                Text(url)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(PlumColors.brand)
                                    .textSelection(.enabled)
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PlumColors.sunken)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }

                        HStack(spacing: 12) {
                            Label(item.harness, systemImage: "cpu")
                            Label(PlumRelativeTime.format(epochMs: item.requestedAt), systemImage: "clock")
                        }
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                    }
                    .padding(18)
                }

                if appModel.requireFaceIDForSensitiveActions {
                    HStack(spacing: 8) {
                        Image(systemName: "faceid").foregroundStyle(PlumColors.brand)
                        Text("点击「批准执行」前会进行 Face ID 身份确认，并重新核验电脑端状态。")
                            .font(.caption)
                            .foregroundStyle(PlumColors.textMuted)
                    }
                    .padding(.horizontal, 4)
                }

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(PlumColors.statusDanger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                VStack(spacing: 12) {
                    PlumPrimaryButton(
                        isSubmitting ? "正在核验并提交…" : "批准执行",
                        systemImage: appModel.requireFaceIDForSensitiveActions ? "faceid" : "checkmark.circle.fill",
                        isLoading: isSubmitting
                    ) {
                        submitDecision(action: "accept")
                    }
                    .disabled(isSubmitting)

                    PlumSoftButton("拒绝此操作", systemImage: "xmark.circle", tone: .danger) {
                        submitDecision(action: "decline")
                    }
                    .disabled(isSubmitting)
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("确认操作")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
    }

    private func submitDecision(action: String) {
        isSubmitting = true
        errorText = nil
        Task {
            // 1. Re-verify live status before mutating so stale approvals never duplicate
            if let liveStatus = try? await appModel.fetchElicitationStatus(runtimeId: runtimeId, elicitationId: item.elicitationId),
               liveStatus.status != "pending" {
                isSubmitting = false
                if let onAlreadyResolved {
                    onAlreadyResolved(liveStatus.resolved)
                } else {
                    appModel.showToast("该请求已在电脑端处理")
                    dismiss()
                }
                return
            }

            // 2. Face ID biometric gate for approval
            if action == "accept" && appModel.requireFaceIDForSensitiveActions {
                let ok = await appModel.authenticateBiometrics(reason: "验证身份以批准任务操作")
                guard ok else {
                    isSubmitting = false
                    errorText = "未通过 Face ID 验证，已取消操作"
                    return
                }
            }

            do {
                try await appModel.resolveElicitation(
                    runtimeId: runtimeId,
                    projectId: projectId,
                    taskId: item.taskId,
                    runId: item.runId,
                    elicitationId: item.elicitationId,
                    action: action,
                    contentJSONData: action == "accept" ? Data("{}".utf8) : nil
                )
                appModel.showToast(action == "accept" ? "已批准并继续执行" : "已拒绝该操作")
                dismiss()
            } catch {
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}

/// Screen #07: Structured Question Form supporting `single_select`, `multi_select`, `text`,
/// `number`, `boolean`, `customFieldKey`, and `secret` fields.
/// Works seamlessly for both live `PendingElicitationItem` and async `TaskMessage.questions`.
struct QuestionFormView: View {
    @Environment(\.dismiss) private var dismiss
    let appModel: AppModel
    let runtimeId: String
    let projectId: String
    let taskId: String
    let title: String
    let fields: [ElicitationField]
    let liveElicitation: PendingElicitationItem?
    var onAsyncReplySubmit: ((String) -> Void)?

    @State private var stringValues: [String: String] = [:]
    @State private var multiValues: [String: Set<String>] = [:]
    @State private var boolValues: [String: Bool] = [:]
    @State private var customValues: [String: String] = [:]
    @State private var isSubmitting = false
    @State private var errorText: String? = nil

    init(
        appModel: AppModel,
        runtimeId: String,
        item: PendingElicitationItem
    ) {
        self.appModel = appModel
        self.runtimeId = runtimeId
        self.projectId = item.projectId ?? "__general__"
        self.taskId = item.taskId
        self.title = item.message
        self.fields = item.fields
        self.liveElicitation = item
        self.onAsyncReplySubmit = nil
    }

    init(
        appModel: AppModel,
        key: RuntimeTaskKey,
        title: String,
        fields: [ElicitationField],
        onAsyncReplySubmit: @escaping (String) -> Void
    ) {
        self.appModel = appModel
        self.runtimeId = key.runtimeId
        self.projectId = key.projectId
        self.taskId = key.taskId
        self.title = title
        self.fields = fields
        self.liveElicitation = nil
        self.onAsyncReplySubmit = onAsyncReplySubmit
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumCard {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            PlumGlyph("questionmark.bubble.fill", tone: .brand, size: 32)
                            Text(liveElicitation != nil ? "Agent 正在等你补充信息" : "请确认以下方案问题")
                                .font(.headline)
                            Spacer()
                        }
                        if !title.isEmpty {
                            Text(title)
                                .font(.subheadline)
                                .foregroundStyle(PlumColors.textMuted)
                        }
                    }
                    .padding(16)
                }

                ForEach(fields) { field in
                    fieldCard(field)
                }

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(PlumColors.statusDanger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                VStack(spacing: 10) {
                    PlumPrimaryButton(
                        isSubmitting ? "提交中…" : "提交并继续",
                        systemImage: "paperplane.fill",
                        isLoading: isSubmitting
                    ) {
                        submit()
                    }
                    .disabled(isSubmitting)

                    if liveElicitation != nil {
                        PlumSoftButton("跳过 / 取消", tone: .muted) {
                            declineLive()
                        }
                        .disabled(isSubmitting)
                    }
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("补充信息")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            hydrateDefaults()
        }
    }

    private func hydrateDefaults() {
        for field in fields {
            if let def = field.defaultValue {
                switch def {
                case .string(let s): stringValues[field.key] = s
                case .number(let n): stringValues[field.key] = field.integer == true ? "\(Int(n))" : "\(n)"
                case .bool(let b): boolValues[field.key] = b
                case .stringArray(let arr): multiValues[field.key] = Set(arr)
                }
            } else if field.kind == "single_select", let rec = field.options?.first(where: { $0.recommended == true }) {
                stringValues[field.key] = rec.value
            }
        }
    }

    private func fieldCard(_ field: ElicitationField) -> some View {
        PlumCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Text(field.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PlumColors.textPrimary)
                    if field.required {
                        Text("*").foregroundStyle(PlumColors.statusDanger)
                    }
                    Spacer()
                    if let header = field.header, !header.isEmpty {
                        PlumStatusTag(header, tone: .brand)
                    }
                }

                if let desc = field.description, !desc.isEmpty {
                    Text(desc)
                        .font(.caption)
                        .foregroundStyle(PlumColors.textMuted)
                }

                switch field.kind {
                case "single_select":
                    VStack(spacing: 8) {
                        ForEach(field.options ?? []) { opt in
                            let selected = stringValues[field.key] == opt.value
                            Button {
                                stringValues[field.key] = opt.value
                            } label: {
                                HStack(alignment: .top, spacing: 10) {
                                    Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                                        .foregroundStyle(selected ? PlumColors.brand : PlumColors.textMuted)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(opt.label)
                                                .font(.subheadline.weight(selected ? .semibold : .regular))
                                                .foregroundStyle(PlumColors.textPrimary)
                                            if opt.recommended == true {
                                                PlumStatusTag("推荐", tone: .good)
                                            }
                                        }
                                        if let desc = opt.description, !desc.isEmpty {
                                            Text(desc)
                                                .font(.caption)
                                                .foregroundStyle(PlumColors.textMuted)
                                        }
                                    }
                                    Spacer()
                                }
                                .padding(10)
                                .background(selected ? PlumColors.brandSoft : PlumColors.sunken)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                case "multi_select":
                    VStack(spacing: 8) {
                        ForEach(field.options ?? []) { opt in
                            let selected = multiValues[field.key]?.contains(opt.value) == true
                            Button {
                                var set = multiValues[field.key] ?? []
                                if selected { set.remove(opt.value) } else { set.insert(opt.value) }
                                multiValues[field.key] = set
                            } label: {
                                HStack(alignment: .top, spacing: 10) {
                                    Image(systemName: selected ? "checkmark.square.fill" : "square")
                                        .foregroundStyle(selected ? PlumColors.brand : PlumColors.textMuted)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(opt.label)
                                            .font(.subheadline.weight(selected ? .semibold : .regular))
                                            .foregroundStyle(PlumColors.textPrimary)
                                        if let desc = opt.description, !desc.isEmpty {
                                            Text(desc).font(.caption).foregroundStyle(PlumColors.textMuted)
                                        }
                                    }
                                    Spacer()
                                }
                                .padding(10)
                                .background(selected ? PlumColors.brandSoft : PlumColors.sunken)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                case "boolean":
                    Toggle(
                        isOn: Binding(
                            get: { boolValues[field.key] ?? false },
                            set: { boolValues[field.key] = $0 }
                        )
                    ) {
                        Text(boolValues[field.key] == true ? "是" : "否")
                            .font(.subheadline)
                    }
                    .tint(PlumColors.brand)
                case "number":
                    TextField(
                        "请输入数字",
                        text: Binding(
                            get: { stringValues[field.key] ?? "" },
                            set: { stringValues[field.key] = $0 }
                        )
                    )
                    .keyboardType(field.integer == true ? .numberPad : .decimalPad)
                    .padding(10)
                    .background(PlumColors.sunken)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                default:
                    if field.secret == true {
                        SecureField(
                            "输入敏感值（不会明文保存）",
                            text: Binding(
                                get: { stringValues[field.key] ?? "" },
                                set: { stringValues[field.key] = $0 }
                            )
                        )
                        .padding(10)
                        .background(PlumColors.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    } else {
                        TextField(
                            "请输入回答",
                            text: Binding(
                                get: { stringValues[field.key] ?? "" },
                                set: { stringValues[field.key] = $0 }
                            ),
                            axis: .vertical
                        )
                        .lineLimit(2...5)
                        .padding(10)
                        .background(PlumColors.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }

                if field.customFieldKey != nil {
                    TextField(
                        field.customPlaceholder ?? "或填写自定义补充说明…",
                        text: Binding(
                            get: { customValues[field.key] ?? "" },
                            set: { customValues[field.key] = $0 }
                        )
                    )
                    .font(.footnote)
                    .padding(10)
                    .background(PlumColors.sunken)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .padding(16)
        }
    }

    private func submit() {
        if let err = ElicitationHelper.validate(
            fields: fields,
            stringValues: stringValues,
            multiValues: multiValues,
            boolValues: boolValues,
            customValues: customValues
        ) {
            errorText = err
            return
        }

        let content = ElicitationHelper.buildContentJSON(
            fields: fields,
            stringValues: stringValues,
            multiValues: multiValues,
            boolValues: boolValues,
            customValues: customValues
        )

        if let onAsyncReplySubmit {
            var lines: [String] = []
            for field in fields {
                if let val = content[field.key] {
                    lines.append("- **\(field.header ?? field.title)**: \(val)")
                }
                if let ck = field.customFieldKey, let cval = content[ck] {
                    lines.append("- **\(field.header ?? field.title) (补充)**: \(cval)")
                }
            }
            onAsyncReplySubmit(lines.joined(separator: "\n"))
            dismiss()
            return
        }

        guard let live = liveElicitation else { return }
        let contentData = try? JSONSerialization.data(withJSONObject: content)
        isSubmitting = true
        errorText = nil
        Task {
            do {
                try await appModel.resolveElicitation(
                    runtimeId: runtimeId,
                    projectId: projectId,
                    taskId: taskId,
                    runId: live.runId,
                    elicitationId: live.elicitationId,
                    action: "accept",
                    contentJSONData: contentData
                )
                appModel.showToast("已提交回答")
                dismiss()
            } catch {
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }

    private func declineLive() {
        guard let live = liveElicitation else { return }
        isSubmitting = true
        Task {
            do {
                try await appModel.resolveElicitation(
                    runtimeId: runtimeId,
                    projectId: projectId,
                    taskId: taskId,
                    runId: live.runId,
                    elicitationId: live.elicitationId,
                    action: "decline"
                )
                dismiss()
            } catch {
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}

/// Screen #24: Read-only notice when a deep-linked approval/question was already handled on desktop.
struct StaleInteractionView: View {
    let appModel: AppModel
    let runtimeId: String
    let projectId: String?
    let taskId: String
    let resolved: RecentlyResolvedElicitation?
    let message: String

    private var resolvedProjectId: String {
        projectId ?? "__general__"
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                PlumCard {
                    VStack(spacing: 14) {
                        PlumGlyph("checkmark.seal.fill", tone: .good, size: 52)
                        Text("此请求已在其他终端处理")
                            .font(.title3.bold())
                            .foregroundStyle(PlumColors.textPrimary)
                        Text(message)
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textMuted)
                            .multilineTextAlignment(.center)

                        if let resolved {
                            VStack(spacing: 8) {
                                HStack {
                                    Text("处理结果").font(.caption).foregroundStyle(PlumColors.textMuted)
                                    Spacer()
                                    PlumStatusTag(
                                        resolved.action == "accept" ? "已批准" : "已拒绝/取消",
                                        tone: resolved.action == "accept" ? .good : .muted
                                    )
                                }
                                HStack {
                                    Text("处理来源").font(.caption).foregroundStyle(PlumColors.textMuted)
                                    Spacer()
                                    Text(resolved.resolvedBy ?? resolved.source)
                                        .font(.caption.monospaced())
                                }
                                HStack {
                                    Text("处理时间").font(.caption).foregroundStyle(PlumColors.textMuted)
                                    Spacer()
                                    Text(PlumRelativeTime.format(epochMs: resolved.resolvedAt))
                                        .font(.caption)
                                }
                            }
                            .padding(12)
                            .background(PlumColors.sunken)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }

                        NavigationLink(value: AppRoute.taskChat(
                            key: RuntimeTaskKey(runtimeId: runtimeId, projectId: resolvedProjectId, taskId: taskId),
                            projectName: appModel.projectName(runtimeId: runtimeId, projectId: resolvedProjectId),
                            isGeneral: resolvedProjectId == "__general__"
                        )) {
                            Text("查看任务最新进展")
                                .fontWeight(.semibold)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 14)
                                .background(PlumColors.brand)
                                .foregroundStyle(PlumColors.brandOnSolid)
                                .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
                        }
                    }
                    .padding(20)
                }
            }
            .padding()
        }
        .background(PlumColors.canvas.ignoresSafeArea())
        .navigationTitle("状态已更新")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
    }
}
