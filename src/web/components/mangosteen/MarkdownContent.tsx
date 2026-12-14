import {
  Children,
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
import { Check, Copy, Download, ImagePlus } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import ReactMarkdown, { type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { scratchFileUrl, taskAttachmentUrl, taskDiffImageUrl } from "../../api.ts";
import { classifyMarkdownHref, type ParsedFileLink } from "../../lib/markdownLinks.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { ImageLightbox, isSameOriginDownloadUrl, type LightboxImageItem } from "./AttachmentPreview.tsx";
import { useFileLinkHandler, type FileLinkHandler } from "./FileLinkContext.tsx";
import { useMarkdownMediaContext, type MarkdownMediaContextValue } from "./MarkdownMediaContext.tsx";

const InsideMarkdownLinkContext = createContext(false);

const REMARK_PLUGINS = [remarkGfm];
const ALLOWED_MEDIA_URL_RE = /^https?:\/\//i;
const MGS_ATTACHMENT_RE = /^mgs-attachment:\/\/(ATT-[A-Za-z0-9][A-Za-z0-9._-]{0,59})$/;
const RELATIVE_IMAGE_CANDIDATE_RE = /^(?!\/)(?!.*:)(?!.*\\)[^\0]+\.(?:png|jpe?g|gif|webp|svg)$/i;
const SAFE_RELATIVE_IMAGE_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*:)[A-Za-z0-9._\-\u4e00-\u9fff/ ]+\.(?:png|jpe?g|gif|webp|svg)$/i;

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

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  return (
    <div className="console-msg-codeblock">
      <div className="console-msg-code-head">
        <span className="console-msg-code-lang">{lang || "text"}</span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="console-msg-code-copy"
          aria-label={copied ? "已复制" : "复制代码"}
          title={copied ? "已复制" : "复制代码"}
          onClick={() => void handleCopy()}
        >
          {copied ? <Check aria-hidden="true" className="size-3.5 text-success-foreground" /> : <Copy aria-hidden="true" className="size-3.5" />}
        </Button>
      </div>
      <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
        <pre className="console-msg-code">
          <code>{code}</code>
        </pre>
      </ScrollArea>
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
  blockquote({ node: _node, className, ...props }) {
    return <blockquote {...props} className={cn("console-msg-quote", className)} />;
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
  table({ node: _node, className, ...props }) {
    return (
      <ScrollArea className="console-msg-table-wrap h-auto" overscrollContain>
        <table {...props} className={cn("console-msg-table", className)} />
      </ScrollArea>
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

function createAnchorComponent(
  onOpenFileLink: FileLinkHandler | null,
  mediaContext: MarkdownMediaContextValue | null,
  onOpenLightbox: (item: LightboxImageItem) => void,
): Components["a"] {
  return function MarkdownAnchor({ node: _node, className, href, children, onClick, onKeyDown, ...props }) {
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
              onOpenLightbox({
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
          className={cn("console-link", className)}
          onClick={handleFileActivate}
          onKeyDown={handleFileKeyDown}
        >
          <InsideMarkdownLinkContext.Provider value={true}>{children}</InsideMarkdownLinkContext.Provider>
        </a>
      );
    }

    // Blocked, empty, or unhandled local link: render plain inline text instead of an empty `<a href="">`.
    return <span className={className}>{children}</span>;
  };
}

function createImageComponent(
  mediaContext: MarkdownMediaContextValue | null,
  onOpenLightbox: (item: LightboxImageItem) => void,
): Components["img"] {
  return function MarkdownImage({ node: _node, src, alt, title, className }) {
    const insideLink = useContext(InsideMarkdownLinkContext);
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
        className="group relative my-2 inline-flex max-w-full flex-col overflow-hidden rounded-xl border border-border/65 bg-muted/25 shadow-xs align-middle"
      >
        <button
          type="button"
          title={title ?? `点击放大预览 ${label}`}
          aria-label={`预览图片 ${label}`}
          onClick={() =>
            onOpenLightbox({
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
          <span className="flex items-center justify-between gap-2 border-t border-border/50 bg-background/80 px-2.5 py-1 text-[11px] text-muted-foreground">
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
                  className="h-6 px-1.5 text-[11px]"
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
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
  onOpenFileLink,
}: {
  content: string;
  className?: string;
  onOpenFileLink?: FileLinkHandler;
}) {
  const contextHandler = useFileLinkHandler();
  const mediaContext = useMarkdownMediaContext();
  const effectiveHandler = onOpenFileLink ?? contextHandler;
  const [lightboxImage, setLightboxImage] = useState<LightboxImageItem | null>(null);

  const components = useMemo<Components>(
    () => ({
      ...BASE_MARKDOWN_COMPONENTS,
      a: createAnchorComponent(effectiveHandler, mediaContext, setLightboxImage),
      img: createImageComponent(mediaContext, setLightboxImage),
    }),
    [effectiveHandler, mediaContext],
  );

  return (
    <div className={cn("console-msg-rich text-[14px] leading-[1.68]", className)}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={urlTransform}
        components={components}
      >
        {content}
      </ReactMarkdown>
      <ImageLightbox
        images={lightboxImage ? [lightboxImage] : []}
        activeId={lightboxImage?.id ?? null}
        onActiveIdChange={(id) => {
          if (!id) setLightboxImage(null);
        }}
      />
    </div>
  );
});
