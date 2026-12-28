import { marked, type Token, Tokenizer } from "marked";
import { followsLegacyNetworkPathPrefix } from "./instruction-text";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeHtmlPreservingEntities(value: string): string {
  return escapeHtml(value).replace(/&amp;((?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);)/gi, "&$1");
}

const emailStyles = {
  p: "margin:0 0 6px",
  ol: "margin:0 0 6px;padding-left:20px",
  ul: "margin:0 0 6px;padding-left:20px",
  a: "color:inherit;text-decoration:underline;overflow-wrap:anywhere",
} as const;

function textWithBreaks(text: string) {
  return escapeHtml(text).replaceAll("\n", "<br>");
}

// Output keeps two list levels and prints the rest as source text, so deeper quotes and lists
// are read as plain text instead of being parsed again at every level.
const maxNesting = 4;

class InstructionTokenizer extends Tokenizer {
  private nesting = 0;
  private inQuote = false;

  override blockquote(src: string) {
    // A quote prints as source text, so the inline Markdown of quotes inside it is never needed.
    // The outer quote keeps its own: an HTML link left open there changes the text after it.
    const { inQuote } = this;
    const { inlineQueue } = this.lexer;
    const queued = inlineQueue.length;
    this.inQuote = true;
    const quote = this.nested(() => super.blockquote(src));
    this.inQuote = inQuote;
    if (inQuote) inlineQueue.length = queued;
    return quote;
  }

  override list(src: string) {
    return this.nested(() => super.list(src));
  }

  private nested<T>(parse: () => T) {
    if (this.nesting === maxNesting) return;
    this.nesting += 1;
    try {
      return parse();
    } finally {
      this.nesting -= 1;
    }
  }
}

export function renderInstructions(markdown: string | null, format: "web" | "email" = "web") {
  if (!markdown?.trim()) return null;

  function style(tag: keyof typeof emailStyles) {
    return format === "email" ? ` style="${emailStyles[tag]}"` : "";
  }
  function paragraph(text: string) {
    return `<p${style("p")}>${text}</p>`;
  }
  function inline(tokens: Token[]): string {
    return tokens
      .map((token, index) => {
        switch (token.type) {
          case "text":
            return escapeHtmlPreservingEntities(token.text).replaceAll("\n", "<br>");
          case "escape": {
            const next = tokens[index + 1];
            const legacyNetworkPath =
              token.raw === "\\\\" &&
              next?.type === "text" &&
              followsLegacyNetworkPathPrefix(next.raw);
            return textWithBreaks(legacyNetworkPath ? token.raw : token.text);
          }
          case "br":
            return "<br>";
          case "strong":
          case "em":
            return `<${token.type}>${inline(token.tokens ?? [])}</${token.type}>`;
          case "link": {
            const url = URL.parse(token.href);
            if (url?.protocol !== "https:" && url?.protocol !== "mailto:") {
              return escapeHtml(token.raw);
            }
            const title = token.title
              ? ` title="${escapeHtmlPreservingEntities(token.title)}"`
              : "";
            const prefix = token.autolink && token.raw.startsWith("mailto:") ? "mailto:" : "";
            const label = prefix
              ? escapeHtmlPreservingEntities(token.text.slice(prefix.length))
              : inline(token.tokens ?? []);
            return `${prefix}<a href="${escapeHtml(url.href)}"${title} rel="noopener noreferrer" target="_blank"${style("a")}>${label}</a>`;
          }
          default:
            return textWithBreaks(token.raw);
        }
      })
      .join("");
  }
  function blocks(tokens: Token[], listDepth: number): string {
    return tokens
      .map((token) => {
        switch (token.type) {
          case "space":
            return "";
          case "paragraph":
            return paragraph(inline(token.tokens ?? []));
          case "text":
            return token.tokens ? inline(token.tokens) : textWithBreaks(token.text);
          case "list": {
            if (listDepth === 2) return paragraph(textWithBreaks(token.raw.trimEnd()));
            const tag = token.ordered ? "ol" : "ul";
            const start =
              token.ordered && Number.isInteger(token.start) && token.start !== 1
                ? ` start="${token.start}"`
                : "";
            const items = token.items.map(
              (item: { task?: boolean; raw: string; tokens: Token[] }) =>
                `<li>${item.task ? textWithBreaks(item.raw.trimEnd()) : blocks(item.tokens, listDepth + 1)}</li>`,
            );
            return `<${tag}${start}${style(tag)}>${items.join("")}</${tag}>`;
          }
          default:
            return paragraph(textWithBreaks(token.raw.trimEnd()));
        }
      })
      .join("");
  }

  const tokens = marked.lexer(markdown.trim(), {
    gfm: true,
    breaks: true,
    tokenizer: new InstructionTokenizer(),
  });
  if (markdown.includes("&#")) {
    // Keep encoded newlines as text instead of turning them into Markdown line breaks.
    marked.walkTokens(tokens, (token) => {
      if (token.type === "text" && token.raw.includes("&#")) token.text = token.raw;
    });
  }
  return blocks(tokens, 0);
}
