import Foundation
import SwiftUI

/// Fast, zero-dependency Swift lexical syntax highlighter producing colorized `AttributedString`
/// for Swift, Rust, TypeScript/JavaScript, Python, JSON, Shell/Bash, SQL, and generic code.
/// Shared by both `PlumMarkdownView` fenced code blocks and mobile Diff / File viewers.
public enum PlumSyntaxHighlighter {
    private static let sharedKeywords: Set<String> = [
        // Swift / Rust / TS / Python common control & declaration keywords
        "func", "fn", "let", "var", "const", "mut", "pub", "struct", "class", "enum", "actor",
        "protocol", "trait", "impl", "extension", "interface", "type", "import", "export", "use",
        "mod", "crate", "from", "as", "in", "of", "if", "else", "guard", "switch", "match", "case",
        "default", "for", "while", "loop", "repeat", "break", "continue", "return", "yield", "throw",
        "throws", "try", "catch", "finally", "async", "await", "defer", "do", "where", "some", "any",
        "self", "Self", "super", "true", "false", "nil", "null", "None", "True", "False", "undefined",
        "public", "private", "internal", "fileprivate", "open", "static", "final", "override",
        "def", "class", "lambda", "pass", "with", "raise", "except", "elif", "and", "or", "not",
        "new", "this", "typeof", "instanceof", "void", "readonly", "enum", "unsafe", "ref", "move",
        "init", "deinit", "get", "set", "willSet", "didSet", "inout", "nonisolated", "isolated",
        "select", "from", "where", "insert", "update", "delete", "create", "table", "index",
    ]

    public static func highlight(_ code: String, language: String? = nil) -> AttributedString {
        var result = AttributedString(code)
        result.foregroundColor = PlumColors.codePlain

        guard !code.isEmpty else { return result }
        let lang = (language ?? "").lowercased()
        let isShell = lang == "sh" || lang == "bash" || lang == "zsh" || lang == "shell"
        let isPython = lang == "py" || lang == "python"
        let isJSON = lang == "json" || lang == "jsonc"
        let hashComments = isShell || isPython || lang == "yaml" || lang == "yml" || lang == "toml"

        let chars = Array(code)
        let n = chars.count
        var i = 0

        func apply(_ color: Color, startOffset: Int, endOffset: Int) {
            guard startOffset < endOffset else { return }
            let startIdx = code.index(code.startIndex, offsetBy: startOffset)
            let endIdx = code.index(code.startIndex, offsetBy: endOffset)
            if let attrRange = Range(startIdx..<endIdx, in: result) {
                result[attrRange].foregroundColor = color
            }
        }

        while i < n {
            let ch = chars[i]

            // Line comment: // or # (for shell/python/yaml/toml)
            if (ch == "/" && i + 1 < n && chars[i + 1] == "/") || (hashComments && ch == "#") {
                let start = i
                while i < n && chars[i] != "\n" { i += 1 }
                apply(PlumColors.codeComment, startOffset: start, endOffset: i)
                continue
            }

            // Block comment: /* ... */
            if ch == "/" && i + 1 < n && chars[i + 1] == "*" {
                let start = i
                i += 2
                while i + 1 < n && !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(n, i + 2)
                apply(PlumColors.codeComment, startOffset: start, endOffset: i)
                continue
            }

            // Strings: "...", '...', `...`
            if ch == "\"" || ch == "'" || ch == "`" {
                let quote = ch
                let start = i
                i += 1
                while i < n {
                    if chars[i] == "\\" && i + 1 < n {
                        i += 2
                        continue
                    }
                    if chars[i] == quote {
                        i += 1
                        break
                    }
                    if chars[i] == "\n" && quote != "`" {
                        break
                    }
                    i += 1
                }
                // JSON keys followed by ':' get type color, values get string color
                if isJSON && quote == "\"" {
                    var look = i
                    while look < n && (chars[look] == " " || chars[look] == "\t") { look += 1 }
                    let isKey = look < n && chars[look] == ":"
                    apply(isKey ? PlumColors.codeType : PlumColors.codeString, startOffset: start, endOffset: i)
                } else {
                    apply(PlumColors.codeString, startOffset: start, endOffset: i)
                }
                continue
            }

            // Attributes / Macros: @MainActor, #if, #[derive]
            if (ch == "@" || (!hashComments && ch == "#")) && i + 1 < n && (chars[i + 1].isLetter || chars[i + 1] == "_") {
                let start = i
                i += 1
                while i < n && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_") { i += 1 }
                apply(PlumColors.codeAttribute, startOffset: start, endOffset: i)
                continue
            }

            // Numbers
            if ch.isNumber && (i == 0 || !(chars[i - 1].isLetter || chars[i - 1] == "_")) {
                let start = i
                while i < n && (chars[i].isNumber || chars[i] == "." || chars[i] == "_" || chars[i] == "x" || chars[i] == "X" || ("a"..."f").contains(chars[i]) || ("A"..."F").contains(chars[i])) {
                    i += 1
                }
                apply(PlumColors.codeNumber, startOffset: start, endOffset: i)
                continue
            }

            // Identifiers, keywords, PascalCase types
            if ch.isLetter || ch == "_" {
                let start = i
                while i < n && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_") { i += 1 }
                let token = String(chars[start..<i])
                if sharedKeywords.contains(token) {
                    apply(PlumColors.codeKeyword, startOffset: start, endOffset: i)
                } else if let first = token.first, first.isUppercase, token.count > 1 {
                    apply(PlumColors.codeType, startOffset: start, endOffset: i)
                }
                continue
            }

            i += 1
        }

        return result
    }

    /// Infers a short language identifier from a file path for Diff & Repo file highlighting.
    public static func language(forPath path: String) -> String? {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "swift": return "swift"
        case "rs": return "rust"
        case "ts", "tsx": return "ts"
        case "js", "jsx", "mjs", "cjs": return "js"
        case "py": return "python"
        case "json", "jsonc": return "json"
        case "sh", "zsh", "bash": return "bash"
        case "yml", "yaml": return "yaml"
        case "toml": return "toml"
        case "sql": return "sql"
        default: return nil
        }
    }
}
