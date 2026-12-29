import Foundation

public enum ElicitationRiskLevel: Sendable, Equatable {
    case standard
    case highRisk
}

/// Pure Swift elicitation risk classifier & form validator matching `src/core/elicitation.ts`
/// and `src/web/components/mangosteen/ElicitationCard.tsx`.
public enum ElicitationHelper {
    private static let highRiskKeywords = [
        "rm ", "delete", "drop ", "force", "push", "reset --hard",
        "network", "联网", "密码", "密钥", "token", "secret", "oauth", "授权", "删除", "批准", "执行",
    ]

    /// Distinguishes high-risk confirmation prompts (Screen #06, requires Face ID) from
    /// standard structured decision forms (Screen #07).
    public static func classifyRisk(_ item: PendingElicitationItem) -> ElicitationRiskLevel {
        if item.mode == "url" { return .highRisk }
        if item.fields.isEmpty { return .highRisk }
        if item.fields.contains(where: { $0.secret == true }) { return .highRisk }
        let lower = item.message.lowercased()
        if highRiskKeywords.contains(where: { lower.contains($0) }) {
            return .highRisk
        }
        return .standard
    }

    public static func validate(
        fields: [ElicitationField],
        stringValues: [String: String],
        multiValues: [String: Set<String>],
        boolValues: [String: Bool],
        customValues: [String: String]
    ) -> String? {
        for field in fields {
            let label = field.header ?? field.title
            let custom = (customValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let allowCustomReplace = field.customFieldKey != nil && field.customReplacesSelection != false

            switch field.kind {
            case "single_select":
                let val = (stringValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if field.required && val.isEmpty && !(allowCustomReplace && !custom.isEmpty) {
                    return "请完成必填项「\(label)」"
                }
            case "multi_select":
                let selected = multiValues[field.key] ?? []
                if field.required && selected.isEmpty && !(allowCustomReplace && !custom.isEmpty) {
                    return "请完成必填项「\(label)」"
                }
                if let minItems = field.minItems, !selected.isEmpty && selected.count < minItems {
                    return "「\(label)」至少选择 \(minItems) 项"
                }
                if let maxItems = field.maxItems, selected.count > maxItems {
                    return "「\(label)」最多选择 \(maxItems) 项"
                }
            case "text":
                let val = (stringValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if field.required && val.isEmpty {
                    return "请填写必填项「\(label)」"
                }
                if let minLen = field.minLength, !val.isEmpty && val.count < minLen {
                    return "「\(label)」至少需要 \(minLen) 个字符"
                }
                if let maxLen = field.maxLength, val.count > maxLen {
                    return "「\(label)」不能超过 \(maxLen) 个字符"
                }
            case "number":
                let raw = (stringValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if field.required && raw.isEmpty {
                    return "请填写必填数值「\(label)」"
                }
                if !raw.isEmpty {
                    guard let num = Double(raw) else {
                        return "「\(label)」必须是有效数字"
                    }
                    if field.integer == true && floor(num) != num {
                        return "「\(label)」必须是整数"
                    }
                    if let minV = field.minimum, num < minV {
                        return "「\(label)」不能小于 \(minV)"
                    }
                    if let maxV = field.maximum, num > maxV {
                        return "「\(label)」不能大于 \(maxV)"
                    }
                }
            case "boolean":
                if field.required && boolValues[field.key] == nil {
                    return "请确认「\(label)」"
                }
            default:
                break
            }
        }
        return nil
    }

    public static func buildContentJSON(
        fields: [ElicitationField],
        stringValues: [String: String],
        multiValues: [String: Set<String>],
        boolValues: [String: Bool],
        customValues: [String: String]
    ) -> [String: Any] {
        var content: [String: Any] = [:]
        for field in fields {
            let custom = (customValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let allowCustomReplace = field.customFieldKey != nil && field.customReplacesSelection != false

            switch field.kind {
            case "single_select":
                if let customKey = field.customFieldKey, !custom.isEmpty {
                    content[customKey] = custom
                    if !allowCustomReplace, let v = stringValues[field.key], !v.isEmpty {
                        content[field.key] = v
                    }
                } else if let v = stringValues[field.key], !v.isEmpty {
                    content[field.key] = v
                }
            case "multi_select":
                let selected = Array(multiValues[field.key] ?? []).sorted()
                if !selected.isEmpty { content[field.key] = selected }
                if let customKey = field.customFieldKey, !custom.isEmpty {
                    content[customKey] = custom
                }
            case "text":
                let v = (stringValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !v.isEmpty { content[field.key] = v }
            case "number":
                let raw = (stringValues[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if let num = Double(raw) {
                    content[field.key] = field.integer == true ? Int(num) : num
                }
            case "boolean":
                if let b = boolValues[field.key] { content[field.key] = b }
            default:
                break
            }
        }
        return content
    }
}
