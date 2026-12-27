import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  AppWindow,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  ImagePlus,
  Info,
  Lightbulb,
  OctagonAlert,
  Sparkles,
  WrapText,
} from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import ReactMarkdown, { type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { scratchFileUrl, taskAttachmentUrl, taskDiffImageUrl } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { getCachedHighlighter, loadCodeHighlighter } from "../../lib/codeHighlightLoader.ts";
import {
  canManuallyPreviewHtml,
  isHtmlLanguage,
  isPreviewableHtmlDocument,
} from "../../lib/htmlSandbox.ts";
import {
  detectTrailingUnclosedFence,
  hasMarkdownReferenceContext,
  isMermaidMindmapSyntax,
  splitMarkdownBlocksWithMeta,
  type UnclosedFenceInfo,
} from "../../lib/markdownBlocks.ts";
import { usePersistedBlockState } from "../../lib/markdownBlockState.ts";
import { classifyMarkdownHref, type ParsedFileLink } from "../../lib/markdownLinks.ts";
import { cn } from "../../lib/utils.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { ImageLightbox, isSameOriginDownloadUrl, type LightboxImageItem } from "./AttachmentPreview.tsx";
import { useFileLinkHandler, type FileLinkHandler } from "./FileLinkContext.tsx";
import { HtmlSandboxPreview } from "./HtmlSandboxPreview.tsx";
import { useMarkdownMediaContext, type MarkdownMediaContextValue } from "./MarkdownMediaContext.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";

const InsideMarkdownLinkContext = createContext(false);

interface MarkdownBlockContextValue {
  streaming: boolean;
  unclosedFence?: UnclosedFenceInfo;
  scopeKey: string | null;
}

const DEFAULT_MARKDOWN_BLOCK_CONTEXT: MarkdownBlockContextValue = {
  streaming: false,
  scopeKey: null,
};

const MarkdownBlockContext = createContext<MarkdownBlockContextValue>(
  DEFAULT_MARKDOWN_BLOCK_CONTEXT,
);

interface MarkdownRenderContextValue {
  onOpenFileLink: FileLinkHandler | null;
  mediaContext: MarkdownMediaContextValue | null;
  onOpenLightbox: (item: LightboxImageItem) => void;
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue | null>(null);

const REMARK_PLUGINS = [remarkGfm];
const ALLOWED_MEDIA_URL_RE = /^https?:\/\//i;
const MGS_ATTACHMENT_RE = /^mgs-attachment:\/\/(ATT-[A-Za-z0-9][A-Za-z0-9._-]{0,59})$/;
const RELATIVE_IMAGE_CANDIDATE_RE = /^(?!\/)(?!.*:)(?!.*\\)[^\0]+\.(?:png|jpe?g|gif|webp|svg)$/i;
const SAFE_RELATIVE_IMAGE_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*:)[A-Za-z0-9._\-\u4e00-\u9fff/ ]+\.(?:png|jpe?g|gif|webp|svg)$/i;
const LONG_CODE_LINE_THRESHOLD = 20;

export function parseMgsAttachmentUri(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = MGS_ATTACHMENT_RE.exec(raw.trim());
  return match ? match[1]! : null;
}

export function resolveRelativeMediaPath(rawRel: string, baseDir?: string): string | null {
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\0") || trimmed.includes("\\") || trimmed.includes(":")) {
    return null;
  }
  const stack: string[] = [];
  if (baseDir) {
    for (const seg of baseDir.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") return null;
      stack.push(seg);
    }
  }
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;
  const resolved = stack.join("/");
  return SAFE_RELATIVE_IMAGE_RE.test(resolved) ? resolved : null;
}

interface MdastNode {
  type: string;
  url?: string;
  identifier?: string;
  children?: MdastNode[];
}

export function extractEmbeddedAttachmentIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  if (!markdown || !markdown.includes("mgs-attachment://")) return ids;
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as MdastNode;

  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MdastNode) => {
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      definitions.set(node.identifier.toLowerCase(), node.url);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) collectDefinitions(child);
    }
  };
  collectDefinitions(tree);

  const collectImages = (node: MdastNode) => {
    if (node.type === "image" && typeof node.url === "string") {
      const id = parseMgsAttachmentUri(node.url);
      if (id) ids.add(id);
    } else if (node.type === "imageReference" && typeof node.identifier === "string") {
      const defUrl = definitions.get(node.identifier.toLowerCase());
      const id = parseMgsAttachmentUri(defUrl);
      if (id) ids.add(id);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) collectImages(child);
    }
  };
  collectImages(tree);
  return ids;
}

const urlTransform: UrlTransform = (url, key) => {
  const trimmed = url.trim();
  if (MGS_ATTACHMENT_RE.test(trimmed)) {
    return trimmed;
  }
  if (key === "href") {
    const classified = classifyMarkdownHref(trimmed);
    return classified.kind === "blocked" ? "" : trimmed;
  }
  if (ALLOWED_MEDIA_URL_RE.test(trimmed)) return trimmed;
  if (RELATIVE_IMAGE_CANDIDATE_RE.test(trimmed)) return trimmed;
  return "";
};

function formatFileLinkTitle(link: ParsedFileLink): string {
  const loc =
    link.line !== undefined
      ? link.endLine !== undefined
        ? `${link.path}#L${link.line}-L${link.endLine}`
        : `${link.path}#L${link.line}`
      : link.path;
  return `在右侧边栏查看 ${loc}`;
}

function hasTextSelectionInside(element: HTMLElement): boolean {
  if (typeof window === "undefined") return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString()) return false;
  return Boolean(sel.anchorNode && element.contains(sel.anchorNode));
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

function extractCode(children: ReactNode): { code: string; lang: string } {
  const element = Children.toArray(children).find((child) => isValidElement(child)) as
    | ReactElement<{ className?: string; children?: ReactNode }>
    | undefined;
  if (!element) return { code: nodeText(children), lang: "" };
  const className = typeof element.props.className === "string" ? element.props.className : "";
  const lang = /(?:^|\s)language-([^\s]+)/.exec(className)?.[1] ?? "";
  return { code: nodeText(element.props.children).replace(/\n$/, ""), lang };
}

function renderDiffCode(code: string) {
  const lines = code.split("\n");
  return (
    <div className="console-msg-diff-code">
      {lines.map((line, i) => {
        const kind =
          line.startsWith("+") && !line.startsWith("+++")
            ? "add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "del"
              : line.startsWith("@@")
                ? "hunk"
                : "ctx";
        return (
          <div key={i} className="console-msg-diff-line" data-kind={kind}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

function shortBlockHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(36)}-${input.length.toString(36)}`;
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const blockCtx = useContext(MarkdownBlockContext);
  const lowerLang = lang.trim().toLowerCase();
  // Use one uniform identity scheme across both streaming block renders and historical full-document renders.
  const stateKey = blockCtx.scopeKey
    ? `${blockCtx.scopeKey}:${lowerLang || "text"}:${shortBlockHash(code)}`
    : null;
  const [manualHtmlPreview, setManualHtmlPreview] = usePersistedBlockState<boolean>(
    stateKey ? `${stateKey}:html:manual` : null,
    false,
  );

  const isUnclosedThisBlock =
    blockCtx.streaming &&
    Boolean(
      blockCtx.unclosedFence &&
        blockCtx.unclosedFence.lang === lowerLang &&
        blockCtx.unclosedFence.body === code,
    );

  // Route diagram and sandboxed HTML fences
  if (lowerLang === "mermaid") {
    return <MermaidDiagram code={code} streaming={blockCtx.streaming} />;
  }
  if ((lowerLang === "mindmap" || lowerLang === "markmap") && isMermaidMindmapSyntax(code)) {
    return <MermaidDiagram code={code} streaming={blockCtx.streaming} />;
  }
  if (isHtmlLanguage(lowerLang)) {
    if (isUnclosedThisBlock) {
      return <HtmlSandboxPreview code={code} streaming={true} stateKey={stateKey} />;
    }
    if (manualHtmlPreview || isPreviewableHtmlDocument(code)) {
      return <HtmlSandboxPreview code={code} defaultMode="preview" stateKey={stateKey} />;
    }
    if (canManuallyPreviewHtml(code)) {
      return (
        <StandardCodeBlock
          code={code}
          lang={lang}
          stateKey={stateKey}
          onPreviewHtml={() => setManualHtmlPreview(true)}
        />
      );
    }
  }

  return <StandardCodeBlock code={code} lang={lang} stateKey={stateKey} />;
}

function StandardCodeBlock({
  code,
  lang,
  stateKey = null,
  onPreviewHtml,
}: {
  code: string;
  lang: string;
  stateKey?: string | null;
  onPreviewHtml?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = usePersistedBlockState<boolean>(
    stateKey ? `${stateKey}:code:wrap` : null,
    false,
  );
  const [expanded, setExpanded] = usePersistedBlockState<boolean>(
    stateKey ? `${stateKey}:code:expanded` : null,
    false,
  );
  const [highlighterReady, setHighlighterReady] = useState(() => getCachedHighlighter() !== null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lowerLang = lang.trim().toLowerCase();
  const isDiff = lowerLang === "diff" || lowerLang === "patch";
  const lineCount = useMemo(() => (code ? code.split("\n").length : 0), [code]);
  const isLong = lineCount > LONG_CODE_LINE_THRESHOLD;

  useEffect(() => {
    if (isDiff || !lowerLang || highlighterReady) return;
    let cancelled = false;
    void loadCodeHighlighter()
      .then(() => {
        if (!cancelled) setHighlighterReady(true);
      })
      .catch(() => {
        // Fallback silently to plain monospace rendering.
      });
    return () => {
      cancelled = true;
    };
  }, [highlighterReady, isDiff, lowerLang]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const highlighted = useMemo(() => {
    if (isDiff || !lowerLang || !highlighterReady) return null;
    const fn = getCachedHighlighter();
    return fn ? fn(code, lowerLang) : null;
  }, [code, highlighterReady, isDiff, lowerLang]);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="console-msg-codeblock" data-testid="markdown-codeblock" data-lang={lowerLang || "text"}>
      <div className="console-msg-code-head">
        <span className="flex min-w-0 items-center gap-2">
          <span className="console-msg-code-lang">{lang || "text"}</span>
          {lineCount > 1 && (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {lineCount} 行
            </span>
          )}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {onPreviewHtml && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="console-msg-code-copy h-6 px-2 text-xs"
              data-testid="codeblock-preview-html-btn"
              title="在安全沙箱中预览 HTML"
              onClick={onPreviewHtml}
            >
              <AppWindow aria-hidden="true" className="size-3" />
              <span>预览</span>
            </Button>
          )}
          <Button
            type="button"
            size="icon-xs"
            variant={wrap ? "secondary" : "ghost"}
            className="console-msg-code-copy"
            aria-label={wrap ? "取消自动换行" : "自动换行"}
            aria-pressed={wrap}
            title={wrap ? "取消自动换行" : "自动换行"}
            onClick={() => setWrap((w) => !w)}
          >
            <WrapText aria-hidden="true" className="size-3.5" />
          </Button>
          {isLong && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="console-msg-code-copy h-6 px-2 text-xs"
              data-testid="codeblock-expand-toggle"
              onClick={() => setExpanded((e) => !e)}
            >
              {expanded ? (
                <>
                  <ChevronUp aria-hidden="true" className="size-3" />
                  <span>收起</span>
                </>
              ) : (
                <>
                  <ChevronDown aria-hidden="true" className="size-3" />
                  <span>展开</span>
                </>
              )}
            </Button>
          )}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className="console-msg-code-copy"
            aria-label={copied ? "已复制" : "复制代码"}
            title={copied ? "已复制" : "复制代码"}
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>
      </div>
      <ScrollArea
        className={cn("console-msg-code-scroll h-auto", expanded && "is-expanded")}
        scrollFade={isLong && !expanded}
        overscrollContain
      >
        {isDiff ? (
          <div className={cn("console-msg-code is-diff", wrap && "is-wrapped")}>
            {renderDiffCode(code)}
          </div>
        ) : (
          <pre className={cn("console-msg-code", wrap && "is-wrapped")}>
            {highlighted ? (
              <code
                className={cn("hljs", `language-${highlighted.language}`)}
                dangerouslySetInnerHTML={{ __html: highlighted.html }}
              />
            ) : (
              <code>{code}</code>
            )}
          </pre>
        )}
      </ScrollArea>
    </div>
  );
}

const ALERT_META = {
  NOTE: { label: "说明", icon: Info, tone: "info" },
  TIP: { label: "提示", icon: Lightbulb, tone: "success" },
  IMPORTANT: { label: "重要", icon: Sparkles, tone: "brand" },
  WARNING: { label: "注意", icon: AlertTriangle, tone: "warning" },
  CAUTION: { label: "警告", icon: OctagonAlert, tone: "destructive" },
} as const;

type AlertKind = keyof typeof ALERT_META;

const ALERT_PREFIX_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/;

function stripAlertPrefixFromInlineChildren(
  children: ReactNode,
): { kind: AlertKind; nextChildren: ReactNode[] } | null {
  const nodes = Children.toArray(children);
  for (let i = 0; i < nodes.length; i++) {
    const item = nodes[i];
    if (typeof item === "string") {
      if (!item.trim()) continue;
      const match = ALERT_PREFIX_RE.exec(item);
      if (!match) return null;
      const kind = match[1] as AlertKind;
      const remainder = item.slice(match[0].length);
      const next = [...nodes];
      if (remainder.length > 0) {
        next[i] = remainder;
      } else {
        next.splice(i, 1);
        // Drop a trailing <br /> immediately after `[!NOTE]\n` if present.
        const following = next[i];
        if (isValidElement(following) && following.type === "br") {
          next.splice(i, 1);
        }
      }
      return { kind, nextChildren: next };
    }
    // Non-string leading element (e.g. link/image/bold) cannot start with `[!NOTE]`.
    return null;
  }
  return null;
}

function detectGitHubAlert(children: ReactNode): { kind: AlertKind; rest: ReactNode } | null {
  const arr = Children.toArray(children);
  for (let i = 0; i < arr.length; i++) {
    const child = arr[i];
    if (typeof child === "string" && !child.trim()) continue;
    if (!isValidElement<{ children?: ReactNode }>(child)) return null;
    const stripped = stripAlertPrefixFromInlineChildren(child.props.children);
    if (!stripped) return null;
    const nextArr = [...arr];
    const hasRemaining = stripped.nextChildren.some((n) => (typeof n === "string" ? n.trim().length > 0 : true));
    if (hasRemaining) {
      nextArr[i] = cloneElement(child, { key: child.key ?? "alert-first" }, ...stripped.nextChildren);
    } else {
      nextArr.splice(i, 1);
    }
    return { kind: stripped.kind, rest: nextArr };
  }
  return null;
}

function MarkdownTable({
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"table">) {
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [copied, setCopied] = useState(false);

  const handleCopyTable = async () => {
    const table = tableRef.current;
    if (!table) return;
    const rows = Array.from(table.querySelectorAll("tr")).map((tr) =>
      Array.from(tr.querySelectorAll("th, td"))
        .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .join("\t"),
    );
    const ok = await copyTextToClipboard(rows.join("\n"));
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="group/table relative min-w-0">
      <ScrollArea className="console-msg-table-wrap h-auto" overscrollContain>
        <table ref={tableRef} {...props} className={cn("console-msg-table", className)}>
          {children}
        </table>
      </ScrollArea>
      <Button
        type="button"
        size="icon-xs"
        variant="outline"
        title={copied ? "已复制表格" : "复制表格 (TSV)"}
        aria-label={copied ? "已复制表格" : "复制表格"}
        onClick={() => void handleCopyTable()}
        className="absolute end-1.5 top-1.5 opacity-0 shadow-xs transition-opacity duration-150 group-hover/table:opacity-100 focus-visible:opacity-100"
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3 text-success-foreground" />
        ) : (
          <Copy aria-hidden="true" className="size-3" />
        )}
      </Button>
    </div>
  );
}

function makeHeading(level: 1 | 2 | 3 | 4 | 5 | 6): Components["h1"] {
  return ({ node: _node, ...props }) => (
    <div {...props} role="heading" aria-level={level} data-level={level} className="console-msg-heading" />
  );
}

const BASE_MARKDOWN_COMPONENTS: Components = {
  h1: makeHeading(1),
  h2: makeHeading(2),
  h3: makeHeading(3),
  h4: makeHeading(4),
  h5: makeHeading(5),
  h6: makeHeading(6),
  ul({ node: _node, className, ...props }) {
    return <ul {...props} className={cn("console-msg-list", className)} />;
  },
  ol({ node: _node, className, ...props }) {
    return <ol {...props} className={cn("console-msg-list is-ordered", className)} />;
  },
  blockquote({ node: _node, className, children, ...props }) {
    const alert = detectGitHubAlert(children);
    if (alert) {
      const meta = ALERT_META[alert.kind];
      const Icon = meta.icon;
      return (
        <div className="console-msg-callout" data-tone={meta.tone}>
          <div className="console-msg-callout-title">
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{meta.label}</span>
          </div>
          <div className="console-msg-callout-body">{alert.rest}</div>
        </div>
      );
    }
    return (
      <blockquote {...props} className={cn("console-msg-quote", className)}>
        {children}
      </blockquote>
    );
  },
  pre({ children }) {
    const { code, lang } = extractCode(children);
    return <CodeBlock code={code} lang={lang} />;
  },
  code({ node: _node, className, children, ...props }) {
    return (
      <code {...props} className={cn("console-file-ref", className)}>
        {children}
      </code>
    );
  },
  table({ node: _node, className, children, ...props }) {
    return (
      <MarkdownTable {...props} className={className}>
        {children}
      </MarkdownTable>
    );
  },
};

function resolveMarkdownImageSource(
  rawSrc: string | undefined,
  mediaContext: MarkdownMediaContextValue | null,
): { src: string; downloadHref?: string; attachmentId?: string; fileName?: string; caption?: string; size?: number } | null {
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;

  const attId = parseMgsAttachmentUri(trimmed);
  if (attId) {
    if (!mediaContext?.taskId) return null;
    const meta = mediaContext.attachments?.find((a) => a.id === attId);
    const url = taskAttachmentUrl(mediaContext.taskId, attId, mediaContext.projectId);
    return {
      src: url,
      downloadHref: url,
      attachmentId: attId,
      fileName: meta?.name ?? attId,
      caption: meta?.caption,
      size: meta?.size,
    };
  }

  if (ALLOWED_MEDIA_URL_RE.test(trimmed)) {
    return { src: trimmed };
  }

  const resolvedRel = resolveRelativeMediaPath(trimmed, mediaContext?.baseDir);
  if (resolvedRel && mediaContext?.taskId) {
    const fileName = resolvedRel.split("/").pop() ?? resolvedRel;
    if (mediaContext.isGeneral) {
      return {
        src: scratchFileUrl(mediaContext.taskId, resolvedRel, { raw: true }, mediaContext.projectId),
        downloadHref: scratchFileUrl(mediaContext.taskId, resolvedRel, { download: true }, mediaContext.projectId),
        fileName,
      };
    }
    return {
      src: taskDiffImageUrl(mediaContext.taskId, resolvedRel, {}, mediaContext.projectId),
      downloadHref: taskDiffImageUrl(mediaContext.taskId, resolvedRel, { download: true }, mediaContext.projectId),
      fileName,
    };
  }
  return null;
}

const MarkdownAnchor: Components["a"] = function MarkdownAnchor({
  node: _node,
  className,
  href,
  children,
  onClick,
  onKeyDown,
  ...props
}) {
  const renderCtx = useContext(MarkdownRenderContext);
  const onOpenFileLink = renderCtx?.onOpenFileLink ?? null;
  const mediaContext = renderCtx?.mediaContext ?? null;
  const onOpenLightbox = renderCtx?.onOpenLightbox;

  const attId = parseMgsAttachmentUri(href);
  if (attId && mediaContext?.taskId) {
    const meta = mediaContext.attachments?.find((a) => a.id === attId);
    const url = taskAttachmentUrl(mediaContext.taskId, attId, mediaContext.projectId);
    const isImage = meta ? meta.mimeType.startsWith("image/") : true;
    if (isImage) {
      return (
        <a
          {...props}
          href={url}
          data-attachment-link={attId}
          className={cn("console-link", className)}
          onClick={(event) => {
            if (hasTextSelectionInside(event.currentTarget)) return;
            event.preventDefault();
            onOpenLightbox?.({
              id: attId,
              name: meta?.name ?? (nodeText(children) || attId),
              src: url,
              downloadHref: url,
              size: meta?.size,
              caption: meta?.caption,
            });
            onClick?.(event);
          }}
          onKeyDown={onKeyDown}
        >
          <InsideMarkdownLinkContext.Provider value={true}>{children}</InsideMarkdownLinkContext.Provider>
        </a>
      );
    }
    return (
      <a
        {...props}
        href={url}
        target="_blank"
        rel="noreferrer"
        className={cn("console-link", className)}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <InsideMarkdownLinkContext.Provider value={true}>{children}</InsideMarkdownLinkContext.Provider>
      </a>
    );
  }

  const classified = classifyMarkdownHref(href);

  if (classified.kind === "external") {
    return (
      <a
        {...props}
        href={classified.href}
        target="_blank"
        rel="noreferrer"
        className={cn("console-link", className)}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <InsideMarkdownLinkContext.Provider value={true}>{children}</InsideMarkdownLinkContext.Provider>
      </a>
    );
  }

  if (classified.kind === "anchor") {
    return (
      <a
        {...props}
        href={classified.href}
        className={cn("console-link", className)}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <InsideMarkdownLinkContext.Provider value={true}>{children}</InsideMarkdownLinkContext.Provider>
      </a>
    );
  }

  if (classified.kind === "file" && onOpenFileLink) {
    const handleFileActivate = (event: MouseEvent<HTMLAnchorElement>) => {
      if (hasTextSelectionInside(event.currentTarget)) return;
      event.preventDefault();
      onOpenFileLink(classified);
      onClick?.(event);
    };
    const handleFileKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onOpenFileLink(classified);
      }
      onKeyDown?.(event);
    };
    return (
      <a
        {...props}
        role="button"
        tabIndex={0}
        title={props.title ?? formatFileLinkTitle(classified)}
        data-file-link={classified.path}
        className={cn("console-link console-file-link-pill", className)}
        onClick={handleFileActivate}
        onKeyDown={handleFileKeyDown}
      >
        <FileCode2 aria-hidden="true" className="me-0.5 inline size-3 align-[-1.5px] opacity-80" />
        <InsideMarkdownLinkContext.Provider value={true}>{children}</InsideMarkdownLinkContext.Provider>
      </a>
    );
  }

  // Blocked, empty, or unhandled local link: render plain inline text instead of an empty `<a href="">`.
  return <span className={className}>{children}</span>;
};

const MarkdownImage: Components["img"] = function MarkdownImage({ node: _node, src, alt, title, className }) {
  const insideLink = useContext(InsideMarkdownLinkContext);
  const renderCtx = useContext(MarkdownRenderContext);
  const mediaContext = renderCtx?.mediaContext ?? null;
  const onOpenLightbox = renderCtx?.onOpenLightbox;

  const resolved = resolveMarkdownImageSource(typeof src === "string" ? src : undefined, mediaContext);
  if (!resolved) {
    return alt ? <span className="text-xs text-muted-foreground">[{alt}]</span> : null;
  }
  const label = alt?.trim() || resolved.fileName || "图片";
  if (insideLink) {
    return (
      <img
        src={resolved.src}
        alt={label}
        title={title}
        loading="lazy"
        decoding="async"
        data-testid="markdown-linked-image"
        className={cn("my-1 inline-block max-h-[420px] w-auto max-w-full rounded-lg object-contain align-middle", className)}
      />
    );
  }
  const matchedMeta = resolved.attachmentId
    ? mediaContext?.attachments?.find((a) => a.id === resolved.attachmentId)
    : undefined;
  const canDownload = Boolean(resolved.downloadHref && isSameOriginDownloadUrl(resolved.downloadHref));

  return (
    <span
      data-testid="markdown-inline-image"
      data-attachment-id={resolved.attachmentId}
      className="group relative my-2 inline-flex max-w-full flex-col overflow-hidden rounded-lg border border-border bg-surface align-middle"
    >
      <button
        type="button"
        title={title ?? `点击放大预览 ${label}`}
        aria-label={`预览图片 ${label}`}
        onClick={() =>
          onOpenLightbox?.({
            id: resolved.attachmentId ?? resolved.src,
            name: resolved.fileName ?? label,
            src: resolved.src,
            downloadHref: canDownload ? resolved.downloadHref : undefined,
            size: resolved.size,
            caption: resolved.caption,
          })
        }
        className="flex min-h-20 min-w-36 cursor-zoom-in items-center justify-center overflow-hidden bg-muted/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <img
          src={resolved.src}
          alt={label}
          loading="lazy"
          decoding="async"
          className={cn("max-h-[420px] w-auto max-w-full object-contain transition-opacity group-hover:opacity-95", className)}
        />
      </button>
      {(canDownload || (matchedMeta && mediaContext?.onReuseAttachment)) && (
        <span className="flex items-center justify-between gap-2 border-t border-border bg-background px-3 py-1 text-xs text-muted-foreground">
          <span className="min-w-0 truncate font-mono" title={resolved.fileName ?? label}>
            {resolved.fileName ?? label}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {matchedMeta && mediaContext?.onReuseAttachment && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid={`reuse-attachment-${matchedMeta.id}`}
                title="引用此图到输入框继续编辑"
                onClick={() => mediaContext.onReuseAttachment?.(matchedMeta)}
                className="h-6 px-2 text-xs"
              >
                <ImagePlus aria-hidden="true" className="size-3" />
                <span>继续编辑</span>
              </Button>
            )}
            {canDownload && resolved.downloadHref && (
              <Button
                size="icon-xs"
                variant="ghost"
                title="下载原图"
                aria-label={`下载 ${resolved.fileName ?? label}`}
                className="size-6"
                render={<a href={resolved.downloadHref} download={resolved.fileName ?? label} />}
              >
                <Download aria-hidden="true" className="size-3" />
              </Button>
            )}
          </span>
        </span>
      )}
    </span>
  );
};

// Keep the reading typography, but never auto-load media, run previews, or resolve
// repository links from a remote transcript.
const REMOTE_MARKDOWN_COMPONENTS: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  pre: ({ children }) => <div className="min-w-0 overflow-x-auto rounded-lg bg-surface"><pre className="console-msg-code">{children}</pre></div>,
  img: ({ alt }) => <span className="text-muted-foreground">[图片{alt ? ` · ${alt}` : ""}]</span>,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} rel="noopener noreferrer" target="_blank" className="text-brand underline">{children}</a>
    : <span>{children}</span>,
};

export const RemoteMarkdown = memo(function RemoteMarkdown({ text }: { text: string }) {
  return (
    <div className="console-msg-rich console-msg-reading">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={REMOTE_MARKDOWN_COMPONENTS} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  );
});

const STATIC_MARKDOWN_COMPONENTS: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  a: MarkdownAnchor,
  img: MarkdownImage,
};

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  content,
  streaming,
  unclosedFence,
  scopeKey,
}: {
  content: string;
  streaming: boolean;
  unclosedFence?: UnclosedFenceInfo;
  scopeKey: string | null;
}) {
  const blockCtx = useMemo<MarkdownBlockContextValue>(
    () => ({ streaming, unclosedFence, scopeKey }),
    [streaming, unclosedFence, scopeKey],
  );
  return (
    <MarkdownBlockContext.Provider value={blockCtx}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={urlTransform}
        components={STATIC_MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </MarkdownBlockContext.Provider>
  );
});

export const MarkdownContent = memo(function MarkdownContent({
  content,
  reading = false,
  className,
  onOpenFileLink,
  streaming = false,
  scopeKey = null,
}: {
  content: string;
  reading?: boolean;
  className?: string;
  onOpenFileLink?: FileLinkHandler;
  streaming?: boolean;
  /** Optional stable message/run identifier for preserving local widget states across streaming -> persisted transitions. */
  scopeKey?: string | null;
}) {
  const contextHandler = useFileLinkHandler();
  const mediaContext = useMarkdownMediaContext();
  const effectiveHandler = onOpenFileLink ?? contextHandler;
  const [lightboxImage, setLightboxImage] = useState<LightboxImageItem | null>(null);
  // Lock block vs full-document mode on mount so streaming -> completed never switches tree shape
  // and remounts completed blocks, while falling back to full-document parsing when document-wide
  // references/footnotes are present (uniform widget state keys keep local UI state intact).
  const [useBlockRendering] = useState(() => streaming);

  const renderContextValue = useMemo<MarkdownRenderContextValue>(
    () => ({
      onOpenFileLink: effectiveHandler,
      mediaContext,
      onOpenLightbox: setLightboxImage,
    }),
    [effectiveHandler, mediaContext],
  );

  const blockSlices = useMemo(
    () =>
      useBlockRendering && !hasMarkdownReferenceContext(content)
        ? splitMarkdownBlocksWithMeta(content)
        : null,
    [content, useBlockRendering],
  );

  const fullDocUnclosedFence = useMemo(
    () => (!blockSlices && streaming ? (detectTrailingUnclosedFence(content) ?? undefined) : undefined),
    [blockSlices, streaming, content],
  );

  const fullDocBlockCtx = useMemo<MarkdownBlockContextValue>(
    () => ({
      streaming: !blockSlices && streaming,
      unclosedFence: fullDocUnclosedFence,
      scopeKey,
    }),
    [blockSlices, streaming, fullDocUnclosedFence, scopeKey],
  );

  return (
    <MarkdownRenderContext.Provider value={renderContextValue}>
      <div
        className={cn(
          "console-msg-rich",
          reading ? "console-msg-reading" : "text-base leading-6",
          streaming && "is-streaming",
          className,
        )}
      >
        {blockSlices ? (
          blockSlices.map((slice, idx) => {
            const isTrailing = idx === blockSlices.length - 1;
            const blockStreaming = streaming && isTrailing;
            return (
              <MemoMarkdownBlock
                key={idx}
                content={slice.content}
                streaming={blockStreaming}
                unclosedFence={blockStreaming ? slice.unclosedFence : undefined}
                scopeKey={scopeKey}
              />
            );
          })
        ) : (
          <MarkdownBlockContext.Provider value={fullDocBlockCtx}>
            <ReactMarkdown
              remarkPlugins={REMARK_PLUGINS}
              urlTransform={urlTransform}
              components={STATIC_MARKDOWN_COMPONENTS}
            >
              {content}
            </ReactMarkdown>
          </MarkdownBlockContext.Provider>
        )}
        {streaming && content.trim().length > 0 && (
          <span className="mgs-stream-cursor" aria-hidden="true" />
        )}
        <ImageLightbox
          images={lightboxImage ? [lightboxImage] : []}
          activeId={lightboxImage?.id ?? null}
          onActiveIdChange={(id) => {
            if (!id) setLightboxImage(null);
          }}
        />
      </div>
    </MarkdownRenderContext.Provider>
  );
});
