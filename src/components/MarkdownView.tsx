import React from "react";

interface MarkdownViewProps {
  content: string;
  onOpenLink?: (url: string) => void;
  className?: string;
}

/** Parse inline markdown (code, bold, italic, strikethrough, links, bare URLs) into React nodes without dangerouslySetInnerHTML. */
function renderInline(
  text: string,
  onOpenLink?: (url: string) => void,
  keyPrefix = "in"
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Match priority: inline code | markdown link | bold | strikethrough | italic | bare http(s) URL
  const tokenRe =
    /(`[^`]+`)|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^*]+)\*\*|__([^_]+)__)|(~~([^~]+)~~)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<)]+)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${idx++}`;

    if (match[1]) {
      // Inline code
      const code = match[1].slice(1, -1);
      nodes.push(
        <code
          key={key}
          className="px-1.5 py-0.5 mx-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)] font-mono text-[11px]"
        >
          {code}
        </code>
      );
    } else if (match[2]) {
      // [label](url)
      const label = match[3];
      const url = match[4];
      nodes.push(
        <a
          key={key}
          href={url}
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(url);
            }
          }}
          target="_blank"
          rel="noopener noreferrer"
          className="text-indigo-600 dark:text-indigo-400 hover:underline break-all cursor-pointer"
        >
          {label}
        </a>
      );
    } else if (match[5]) {
      // Bold
      const boldText = match[6] ?? match[7] ?? "";
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--text-primary)]">
          {renderInline(boldText, onOpenLink, `${key}-b`)}
        </strong>
      );
    } else if (match[8]) {
      // Strikethrough
      nodes.push(
        <del key={key} className="line-through opacity-75">
          {renderInline(match[9], onOpenLink, `${key}-s`)}
        </del>
      );
    } else if (match[10]) {
      // Italic
      nodes.push(
        <em key={key} className="italic">
          {renderInline(match[11], onOpenLink, `${key}-i`)}
        </em>
      );
    } else if (match[12]) {
      // Bare URL
      const url = match[12].replace(/[.,;!?]+$/, "");
      const trailing = match[12].slice(url.length);
      nodes.push(
        <a
          key={key}
          href={url}
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(url);
            }
          }}
          target="_blank"
          rel="noopener noreferrer"
          className="text-indigo-600 dark:text-indigo-400 hover:underline break-all cursor-pointer"
        >
          {url}
        </a>
      );
      if (trailing) nodes.push(trailing);
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export const MarkdownView: React.FC<MarkdownViewProps> = ({
  content,
  onOpenLink,
  className = "",
}) => {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip blank lines
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing ```
      blocks.push(
        <pre
          key={`code-${i}`}
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 overflow-x-auto font-mono text-[11px] text-[var(--text-primary)] leading-relaxed"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(
        <hr key={`hr-${i}`} className="border-t border-[var(--border-subtle)] my-2" />
      );
      i++;
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2];
      const sizeClass =
        level === 1
          ? "text-[14px] font-semibold text-[var(--text-primary)] pt-0.5"
          : level === 2
            ? "text-[13px] font-semibold text-[var(--text-primary)] pt-0.5"
            : "text-[12.5px] font-semibold text-[var(--text-primary)]";
      blocks.push(
        <div key={`h-${i}`} className={sizeClass}>
          {renderInline(title, onOpenLink, `h-${i}`)}
        </div>
      );
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="border-l-2 border-indigo-500/50 pl-2.5 py-0.5 text-[var(--text-muted)] space-y-1"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInline(ql, onOpenLink, `bq-${i}-${qi}`)}</p>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list (- / * / +)
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="list-disc pl-4 space-y-1">
          {items.map((item, li) => (
            <li key={li} className="leading-relaxed">
              {renderInline(item, onOpenLink, `ul-${i}-${li}`)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list (1. 2. ...)
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={`ol-${i}`} className="list-decimal pl-4 space-y-1">
          {items.map((item, li) => (
            <li key={li} className="leading-relaxed">
              {renderInline(item, onOpenLink, `ol-${i}-${li}`)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Regular paragraph (group contiguous plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith(">") &&
      !lines[i].trim().startsWith("```") &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(
        <p key={`p-${i}`} className="leading-relaxed">
          {paraLines.map((pl, pi) => (
            <React.Fragment key={pi}>
              {pi > 0 && <br />}
              {renderInline(pl, onOpenLink, `p-${i}-${pi}`)}
            </React.Fragment>
          ))}
        </p>
      );
    }
  }

  return (
    <div className={`space-y-2 text-[12px] text-[var(--text-secondary)] ${className}`}>
      {blocks}
    </div>
  );
};
