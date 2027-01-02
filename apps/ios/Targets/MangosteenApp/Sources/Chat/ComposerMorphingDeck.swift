import MangosteenDesignSystem
import MangosteenProtocol
import SwiftUI

/// In-context bottom Decision Deck replacing the normal Composer whenever a live approval
/// or structured question arrives — eliminates "blind approval" while keeping the conversation
/// above completely scrollable.
struct ComposerMorphingDeck: View {
    let store: WorkspaceStore
    let key: RuntimeTaskKey
    let item: PendingElicitationItem
    let onResolved: () -> Void

    @State private var currentFieldIndex = 0
    @State private var stringValues: [String: String] = [:]
    @State private var multiValues: [String: Set<String>] = [:]
    @State private var boolValues: [String: Bool] = [:]
    @State private var customValues: [String: String] = [:]
    @State private var isSubmitting = false
    @State private var errorText: String? = nil
    @State private var resolvedNotice: String? = nil
    @State private var showExpandedSheet = false

    private var isHighRisk: Bool {
        ElicitationHelper.classifyRisk(item) == .highRisk
    }

    private var hasStructuredFields: Bool {
        !item.fields.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let resolvedNotice {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(PlumColors.success.raw)
                    Text(resolvedNotice)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PlumColors.textPrimary)
                    Spacer()
                }
                .padding(14)
            } else {
                headerRow

                if hasStructuredFields {
                    compactQuestionBody
                } else {
                    approvalPayloadBody
                }

                if let errorText {
                    Text(errorText)
                        .font(.caption)
                        .foregroundStyle(PlumColors.danger.text)
                }

                actionButtonsRow
            }
        }
        .padding(14)
        .background(PlumColors.surfaceRaised, in: RoundedRectangle(cornerRadius: PlumRadius.composer, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PlumRadius.composer, style: .continuous)
                .strokeBorder(
                    isHighRisk ? PlumColors.warning.raw.opacity(0.45) : PlumColors.brand.opacity(0.32),
                    lineWidth: 1
                )
        )
        .shadow(color: .black.opacity(0.08), radius: 14, y: 4)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .onAppear {
            hydrateDefaults()
        }
        .sheet(isPresented: $showExpandedSheet) {
            ExpandedQuestionFormSheet(
                title: item.message,
                fields: item.fields,
                stringValues: $stringValues,
                multiValues: $multiValues,
                boolValues: $boolValues,
                customValues: $customValues,
                isSubmitting: isSubmitting,
                onSubmit: { submitStructured() },
                onDecline: { submitDecision(action: "decline") }
            )
            .presentationDetents([.large])
            .presentationCornerRadius(PlumRadius.sheet)
        }
    }

    // MARK: - Header

    private var headerRow: some View {
        HStack(spacing: 8) {
            Image(systemName: isHighRisk ? "exclamationmark.shield.fill" : "questionmark.bubble.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(isHighRisk ? PlumColors.warning.raw : PlumColors.brand)

            Text(isHighRisk ? "需要你的授权确认" : "Agent 等你补充信息")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PlumColors.textPrimary)

            Spacer()

            if hasStructuredFields && item.fields.count > 1 {
                Text("\(currentFieldIndex + 1) / \(item.fields.count)")
                    .font(.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(PlumColors.textSecondary)
            }

            if hasStructuredFields {
                Button {
                    PlumHaptics.selection()
                    showExpandedSheet = true
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PlumColors.textSecondary)
                        .padding(6)
                        .background(PlumColors.surfaceSunken, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("全屏展开填写")
            }
        }
    }

    // MARK: - High-Risk Approval Payload

    private var approvalPayloadBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView {
                Text(item.message)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(PlumColors.textPrimary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 110)
            .padding(10)
            .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            if let url = item.url, !url.isEmpty {
                Text(url)
                    .font(.caption.monospaced())
                    .foregroundStyle(PlumColors.brand)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }
        }
    }

    // MARK: - Compact In-Deck Structured Question

    @ViewBuilder
    private var compactQuestionBody: some View {
        let safeIdx = min(max(currentFieldIndex, 0), item.fields.count - 1)
        let field = item.fields[safeIdx]

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(field.title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PlumColors.textPrimary)
                if field.required {
                    Text("*").foregroundStyle(PlumColors.danger.text)
                }
                Spacer()
            }

            switch field.kind {
            case "single_select":
                ScrollView {
                    VStack(spacing: 6) {
                        ForEach(field.options ?? []) { opt in
                            let selected = stringValues[field.key] == opt.value
                            Button {
                                PlumHaptics.selection()
                                stringValues[field.key] = opt.value
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                        .font(.subheadline)
                                        .foregroundStyle(selected ? PlumColors.brand : PlumColors.textTertiary)
                                    Text(opt.label)
                                        .font(.footnote.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(PlumColors.textPrimary)
                                        .lineLimit(2)
                                    if opt.recommended == true {
                                        PlumBadge("推荐", tone: .success)
                                    }
                                    Spacer()
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .background(
                                    selected ? PlumColors.brandSoft : PlumColors.surfaceSunken,
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 148)

            case "multi_select":
                ScrollView {
                    VStack(spacing: 6) {
                        ForEach(field.options ?? []) { opt in
                            let selected = multiValues[field.key]?.contains(opt.value) == true
                            Button {
                                PlumHaptics.selection()
                                var set = multiValues[field.key] ?? []
                                if selected { set.remove(opt.value) } else { set.insert(opt.value) }
                                multiValues[field.key] = set
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: selected ? "checkmark.square.fill" : "square")
                                        .font(.subheadline)
                                        .foregroundStyle(selected ? PlumColors.brand : PlumColors.textTertiary)
                                    Text(opt.label)
                                        .font(.footnote.weight(selected ? .semibold : .regular))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    Spacer()
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                                .background(
                                    selected ? PlumColors.brandSoft : PlumColors.surfaceSunken,
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 148)

            case "boolean":
                Toggle(isOn: Binding(
                    get: { boolValues[field.key] ?? false },
                    set: { boolValues[field.key] = $0 }
                )) {
                    Text(boolValues[field.key] == true ? "是" : "否")
                        .font(.subheadline)
                }
                .tint(PlumColors.brand)

            case "number":
                TextField("输入数字", text: Binding(
                    get: { stringValues[field.key] ?? "" },
                    set: { stringValues[field.key] = $0 }
                ))
                .keyboardType(field.integer == true ? .numberPad : .decimalPad)
                .font(.subheadline)
                .padding(10)
                .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            default:
                if field.secret == true {
                    SecureField("输入敏感值（不会明文保存）", text: Binding(
                        get: { stringValues[field.key] ?? "" },
                        set: { stringValues[field.key] = $0 }
                    ))
                    .font(.subheadline)
                    .padding(10)
                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                } else {
                    TextField("输入回答…", text: Binding(
                        get: { stringValues[field.key] ?? "" },
                        set: { stringValues[field.key] = $0 }
                    ), axis: .vertical)
                    .lineLimit(1...4)
                    .font(.subheadline)
                    .padding(10)
                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }

            if field.customFieldKey != nil {
                TextField(field.customPlaceholder ?? "或填写自定义补充…", text: Binding(
                    get: { customValues[field.key] ?? "" },
                    set: { customValues[field.key] = $0 }
                ))
                .font(.footnote)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
    }

    // MARK: - Action Buttons Row

    private var actionButtonsRow: some View {
        HStack(spacing: 10) {
            if hasStructuredFields && item.fields.count > 1 {
                if currentFieldIndex > 0 {
                    PlumSecondaryButton("上一题") {
                        withAnimation(.snappy(duration: 0.2)) {
                            currentFieldIndex -= 1
                        }
                    }
                    .frame(width: 88)
                } else {
                    PlumSecondaryButton("跳过") {
                        submitDecision(action: "decline")
                    }
                    .frame(width: 88)
                }

                if currentFieldIndex < item.fields.count - 1 {
                    PlumPrimaryButton("下一题", systemImage: "arrow.right") {
                        withAnimation(.snappy(duration: 0.2)) {
                            currentFieldIndex += 1
                        }
                    }
                } else {
                    PlumPrimaryButton(isSubmitting ? "提交中…" : "提交并继续", systemImage: "paperplane.fill", isLoading: isSubmitting) {
                        submitStructured()
                    }
                    .disabled(isSubmitting)
                }
            } else if hasStructuredFields {
                PlumSecondaryButton("跳过") {
                    submitDecision(action: "decline")
                }
                .frame(width: 88)
                .disabled(isSubmitting)

                PlumPrimaryButton(isSubmitting ? "提交中…" : "提交并继续", systemImage: "paperplane.fill", isLoading: isSubmitting) {
                    submitStructured()
                }
                .disabled(isSubmitting)
            } else {
                PlumSecondaryButton("拒绝", tone: .danger) {
                    submitDecision(action: "decline")
                }
                .disabled(isSubmitting)

                PlumPrimaryButton(
                    isSubmitting ? "核验中…" : "批准执行",
                    systemImage: store.requireFaceIDForSensitiveActions ? "faceid" : "checkmark",
                    isLoading: isSubmitting
                ) {
                    submitDecision(action: "accept")
                }
                .disabled(isSubmitting)
            }
        }
    }

    // MARK: - Helpers & Submission

    private func hydrateDefaults() {
        for field in item.fields {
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

    private func submitStructured() {
        if let err = ElicitationHelper.validate(
            fields: item.fields,
            stringValues: stringValues,
            multiValues: multiValues,
            boolValues: boolValues,
            customValues: customValues
        ) {
            PlumHaptics.warning()
            errorText = err
            return
        }
        let content = ElicitationHelper.buildContentJSON(
            fields: item.fields,
            stringValues: stringValues,
            multiValues: multiValues,
            boolValues: boolValues,
            customValues: customValues
        )
        let data = try? JSONSerialization.data(withJSONObject: content)
        submitDecision(action: "accept", contentData: data)
    }

    private func submitDecision(action: String, contentData: Data? = nil) {
        isSubmitting = true
        errorText = nil
        Task {
            // Silent live verification prevents duplicate action if resolved on desktop
            if let live = try? await store.fetchElicitationStatus(runtimeId: key.runtimeId, elicitationId: item.elicitationId),
               live.status != "pending" {
                isSubmitting = false
                let who = live.resolved?.resolvedBy ?? "其他终端"
                withAnimation(.snappy(duration: 0.25)) {
                    resolvedNotice = "已在 \(who) 处理完成"
                }
                await store.refreshSnapshot(runtimeId: key.runtimeId)
                try? await Task.sleep(for: .seconds(1.2))
                onResolved()
                return
            }

            if action == "accept" && isHighRisk && store.requireFaceIDForSensitiveActions {
                let ok = await store.sessions.authenticateBiometrics(reason: "验证身份以批准任务操作")
                guard ok else {
                    isSubmitting = false
                    PlumHaptics.warning()
                    errorText = "未通过 Face ID 验证"
                    return
                }
            }

            do {
                try await store.resolveElicitation(
                    runtimeId: key.runtimeId,
                    projectId: key.projectId,
                    taskId: item.taskId,
                    runId: item.runId,
                    elicitationId: item.elicitationId,
                    action: action,
                    contentJSONData: contentData ?? (action == "accept" ? Data("{}".utf8) : nil)
                )
                showExpandedSheet = false
                if action == "accept" { PlumHaptics.success() } else { PlumHaptics.light() }
                onResolved()
            } catch {
                PlumHaptics.error()
                errorText = error.localizedDescription
                isSubmitting = false
            }
        }
    }
}

/// Full-height sheet for long structured questions (live or async `TaskMessage.questions`).
struct ExpandedQuestionFormSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let fields: [ElicitationField]
    @Binding var stringValues: [String: String]
    @Binding var multiValues: [String: Set<String>]
    @Binding var boolValues: [String: Bool]
    @Binding var customValues: [String: String]
    let isSubmitting: Bool
    let onSubmit: () -> Void
    var onDecline: (() -> Void)? = nil

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if !title.isEmpty {
                        Text(title)
                            .font(.subheadline)
                            .foregroundStyle(PlumColors.textSecondary)
                            .padding(.horizontal, 4)
                    }

                    ForEach(fields) { field in
                        PlumInsetGroup {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Text(field.title)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PlumColors.textPrimary)
                                    if field.required {
                                        Text("*").foregroundStyle(PlumColors.danger.text)
                                    }
                                    Spacer()
                                }
                                if let desc = field.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.caption)
                                        .foregroundStyle(PlumColors.textSecondary)
                                }

                                switch field.kind {
                                case "single_select":
                                    ForEach(field.options ?? []) { opt in
                                        let selected = stringValues[field.key] == opt.value
                                        Button {
                                            PlumHaptics.selection()
                                            stringValues[field.key] = opt.value
                                        } label: {
                                            HStack(alignment: .top, spacing: 10) {
                                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                                    .foregroundStyle(selected ? PlumColors.brand : PlumColors.textTertiary)
                                                VStack(alignment: .leading, spacing: 2) {
                                                    HStack(spacing: 6) {
                                                        Text(opt.label)
                                                            .font(.subheadline.weight(selected ? .semibold : .regular))
                                                            .foregroundStyle(PlumColors.textPrimary)
                                                        if opt.recommended == true {
                                                            PlumBadge("推荐", tone: .success)
                                                        }
                                                    }
                                                    if let desc = opt.description, !desc.isEmpty {
                                                        Text(desc).font(.caption).foregroundStyle(PlumColors.textSecondary)
                                                    }
                                                }
                                                Spacer()
                                            }
                                            .padding(10)
                                            .background(selected ? PlumColors.brandSoft : PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                        }
                                        .buttonStyle(.plain)
                                    }

                                case "multi_select":
                                    ForEach(field.options ?? []) { opt in
                                        let selected = multiValues[field.key]?.contains(opt.value) == true
                                        Button {
                                            PlumHaptics.selection()
                                            var set = multiValues[field.key] ?? []
                                            if selected { set.remove(opt.value) } else { set.insert(opt.value) }
                                            multiValues[field.key] = set
                                        } label: {
                                            HStack(spacing: 10) {
                                                Image(systemName: selected ? "checkmark.square.fill" : "square")
                                                    .foregroundStyle(selected ? PlumColors.brand : PlumColors.textTertiary)
                                                Text(opt.label)
                                                    .font(.subheadline)
                                                    .foregroundStyle(PlumColors.textPrimary)
                                                Spacer()
                                            }
                                            .padding(10)
                                            .background(selected ? PlumColors.brandSoft : PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                        }
                                        .buttonStyle(.plain)
                                    }

                                case "boolean":
                                    Toggle(isOn: Binding(
                                        get: { boolValues[field.key] ?? false },
                                        set: { boolValues[field.key] = $0 }
                                    )) {
                                        Text(boolValues[field.key] == true ? "是" : "否")
                                    }
                                    .tint(PlumColors.brand)

                                case "number":
                                    TextField("输入数字", text: Binding(
                                        get: { stringValues[field.key] ?? "" },
                                        set: { stringValues[field.key] = $0 }
                                    ))
                                    .keyboardType(field.integer == true ? .numberPad : .decimalPad)
                                    .padding(10)
                                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                                default:
                                    TextField("输入回答", text: Binding(
                                        get: { stringValues[field.key] ?? "" },
                                        set: { stringValues[field.key] = $0 }
                                    ), axis: .vertical)
                                    .lineLimit(2...6)
                                    .padding(10)
                                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }

                                if field.customFieldKey != nil {
                                    TextField(field.customPlaceholder ?? "自定义补充说明…", text: Binding(
                                        get: { customValues[field.key] ?? "" },
                                        set: { customValues[field.key] = $0 }
                                    ))
                                    .font(.footnote)
                                    .padding(10)
                                    .background(PlumColors.surfaceSunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                            }
                            .padding(16)
                        }
                    }

                    VStack(spacing: 10) {
                        PlumPrimaryButton(isSubmitting ? "提交中…" : "提交并继续", systemImage: "paperplane.fill", isLoading: isSubmitting) {
                            onSubmit()
                        }
                        .disabled(isSubmitting)

                        if let onDecline {
                            PlumSecondaryButton("跳过") {
                                onDecline()
                                dismiss()
                            }
                            .disabled(isSubmitting)
                        }
                    }
                }
                .padding(PlumSpacing.lg)
            }
            .background(PlumColors.surfaceNavigator.ignoresSafeArea())
            .navigationTitle("补充信息")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("收起") { dismiss() }
                }
            }
        }
    }
}
