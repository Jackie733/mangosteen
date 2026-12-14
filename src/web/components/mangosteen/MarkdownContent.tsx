import {
  Children,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Check, Copy } from "lucide-react";
import ReactMarkdown, { type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { classifyMarkdownHref, type ParsedFileLink } from "../../lib/markdownLinks.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { useFileLinkHandler, type FileLinkHandler } from "./FileLinkContext.tsx";

const REMARK_PLUGINS = [remarkGfm];
const ALLOWED_MEDIA_URL_RE = /^https?:\/\//i;

const urlTransform: UrlTransform = (url, key) => {
  const trimmed = url.trim();
  if (key === "href") {
    const classified = classifyMarkdownHref(trimmed);
    return classified.kind === "blocked" ? "" : trimmed;
  }
  return ALLOWED_MEDIA_URL_RE.test(trimmed) ? trimmed : "";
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

function createAnchorComponent(onOpenFileLink: FileLinkHandler | null): Components["a"] {
  return function MarkdownAnchor({ node: _node, className, href, children, onClick, onKeyDown, ...props }) {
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
          {children}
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
          {children}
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
          {children}
        </a>
      );
    }

    // Blocked, empty, or unhandled local link: render plain inline text instead of an empty `<a href="">`.
    return <span className={className}>{children}</span>;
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
  const effectiveHandler = onOpenFileLink ?? contextHandler;
  const components = useMemo<Components>(
    () => ({
      ...BASE_MARKDOWN_COMPONENTS,
      a: createAnchorComponent(effectiveHandler),
    }),
    [effectiveHandler],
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
    </div>
  );
});
