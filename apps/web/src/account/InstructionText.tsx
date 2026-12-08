import { parseAbsoluteUrl } from "@ownkey/embed";
import { createElement, type ReactNode, useMemo } from "react";

function renderNode(node: ChildNode, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (!(node instanceof HTMLElement)) return null;
  const children = Array.from(node.childNodes, renderNode);
  const tag = node.localName;

  switch (tag) {
    case "p":
    case "strong":
    case "em":
    case "ul":
    case "li":
      return createElement(tag, { key }, children);
    case "br":
      return <br key={key} />;
    case "ol": {
      const start = node.getAttribute("start");
      return (
        <ol key={key} start={start && /^\d{1,9}$/.test(start) ? Number(start) : undefined}>
          {children}
        </ol>
      );
    }
    case "a": {
      const url = parseAbsoluteUrl(node.getAttribute("href") ?? "");
      return url?.protocol === "https:" || url?.protocol === "mailto:" ? (
        <a
          key={key}
          href={url.href}
          title={node.getAttribute("title") ?? undefined}
          rel="noopener noreferrer"
          target="_blank"
        >
          {children}
        </a>
      ) : (
        children
      );
    }
    default:
      return node.textContent;
  }
}

export function InstructionText({ html }: { html: string }) {
  const content = useMemo(() => {
    // The embed relays account responses through the storefront. Keep its HTML inert.
    const template = document.createElement("template");
    template.innerHTML = html;
    return Array.from(template.content.childNodes, renderNode);
  }, [html]);

  return <div className="step-text muted">{content}</div>;
}
