import { expect, it } from "vitest";
import { renderInstructions } from "../src/markdown";

it("renders paragraphs, line breaks, and emphasis", () => {
  expect(renderInstructions("**Install** the *plugin*.\r\nThen restart.\n\nDone.")).toBe(
    "<p><strong>Install</strong> the <em>plugin</em>.<br>Then restart.</p><p>Done.</p>",
  );
  expect(renderInstructions(" \n\t")).toBeNull();
  expect(renderInstructions(null)).toBeNull();
});

it("renders ordered and bulleted lists with one nested level", () => {
  expect(
    renderInstructions("1. Download\n   - Mac\n     - Universal\n   - Windows\n2. Install"),
  ).toBe(
    "<ol><li>Download<ul><li>Mac<p>- Universal</p></li><li>Windows</li></ul></li><li>Install</li></ol>",
  );
});

it("links to HTTPS and email addresses and escapes the URL and label", () => {
  expect(
    renderInstructions(
      "[Docs & help](https://example.test/docs?q=one&lang=en) [Email](mailto:help@example.test)",
    ),
  ).toBe(
    '<p><a href="https://example.test/docs?q=one&amp;lang=en" rel="noopener noreferrer" target="_blank">Docs &amp; help</a> <a href="mailto:help@example.test" rel="noopener noreferrer" target="_blank">Email</a></p>',
  );
});

it.each(["javascript:example", "data:text/plain,example", "http://example.test", "/docs"])(
  "leaves a link to %s as text",
  (href) => {
    expect(renderInstructions(`[Docs](${href})`)).toBe(`<p>[Docs](${href})</p>`);
  },
);

it("preserves escaped link titles in web and email instructions", () => {
  const input =
    '[Docs](<https://example.test/setup)> "Setup &amp; &amp;copy; \\"guide\\" \\\\ <folder>&#10;Next")';
  const link =
    '<a href="https://example.test/setup)" title="Setup &amp; &amp;copy; &quot;guide&quot; \\ &lt;folder&gt;&#10;Next" rel="noopener noreferrer" target="_blank"';
  expect(renderInstructions(input)).toBe(`<p>${link}>Docs</a></p>`);
  expect(renderInstructions(input, "email")).toBe(
    `<p style="margin:0 0 6px">${link} style="color:inherit;text-decoration:underline;overflow-wrap:anywhere">Docs</a></p>`,
  );
  expect(renderInstructions('[Docs](/docs "Setup guide")')).toBe(
    "<p>[Docs](/docs &quot;Setup guide&quot;)</p>",
  );
});

it("escapes raw markup and preserves unsupported Markdown as text", () => {
  expect(
    renderInstructions(
      "<script>example</script>\n\n## Heading\n\n> Quote\n\n`code` ![Image](https://example.test/picture)",
    ),
  ).toBe(
    "<p>&lt;script&gt;example&lt;/script&gt;</p><p>## Heading</p><p>&gt; Quote</p><p>`code` ![Image](https://example.test/picture)</p>",
  );
});

it("renders the whole maximum-length input", () => {
  const input = `${"x".repeat(1999)}&`;
  expect(renderInstructions(input)).toBe(`<p>${"x".repeat(1999)}&amp;</p>`);
});

it("preserves escaped text produced by the editor without creating tags", () => {
  expect(renderInstructions("Setup &amp; updates &lt;folder&gt;")).toBe(
    "<p>Setup &amp; updates &lt;folder&gt;</p>",
  );
});

it("preserves numeric references without turning encoded whitespace into line breaks", () => {
  const input = "One&#10;Two **Three&#x0A;Four** &#60;folder&#62; &#38;copy;\nNext";
  const html = "One&#10;Two <strong>Three&#x0A;Four</strong> &#60;folder&#62; &#38;copy;<br>Next";
  expect(renderInstructions(input)).toBe(`<p>${html}</p>`);
  expect(renderInstructions(input, "email")).toBe(`<p style="margin:0 0 6px">${html}</p>`);
});

it("keeps the mailto prefix outside bare address links and respects explicit labels", () => {
  const link = '<a href="mailto:help@example.test" rel="noopener noreferrer" target="_blank">';
  expect(renderInstructions("Write to mailto:help@example.test.")).toBe(
    `<p>Write to mailto:${link}help@example.test</a>.</p>`,
  );
  expect(renderInstructions("<mailto:help@example.test> [Email](mailto:help@example.test)")).toBe(
    `<p>${link}mailto:help@example.test</a> ${link}Email</a></p>`,
  );
});

it("keeps nested parentheses in a bare HTTPS link but leaves sentence punctuation outside", () => {
  const url = "https://example.test/setup?options=(install:(zip))";
  expect(renderInstructions(`Read (${url}).`)).toBe(
    `<p>Read (<a href="${url}" rel="noopener noreferrer" target="_blank">${url}</a>).</p>`,
  );
});

it("renders an indented line as the body of its list item", () => {
  expect(renderInstructions("- \n  Unpack the archive.")).toBe(
    "<ul><li>Unpack the archive.</li></ul>",
  );
});

it("preserves a legacy Windows network path and its Markdown-escaped equivalent", () => {
  const path = String.raw`\\server\share`;
  expect(renderInstructions(`Copy the file to ${path}`)).toBe(`<p>Copy the file to ${path}</p>`);
  expect(renderInstructions(String.raw`Copy the file to \\\\server\\share`)).toBe(
    `<p>Copy the file to ${path}</p>`,
  );
});

it.each([
  ["quotes", Array.from({ length: 21 }, (_, level) => `${">".repeat(20 - level)}a`).join("\n")],
  ["lists", `${"- ".repeat(998)}a\nb`],
])("renders deeply nested %s promptly and keeps their text", (_, input) => {
  const started = performance.now();
  const html = renderInstructions(input);
  expect(performance.now() - started).toBeLessThan(500);
  expect(
    html
      ?.replace(/<li>/g, "- ")
      .replace(/<br>|<\/p><p>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replaceAll("&gt;", ">"),
  ).toBe(input);
});

it("does not parse inline Markdown inside quotes, which print as source text", () => {
  const line = '"_a*'.repeat(65);
  const input = Array.from({ length: 7 }, (_, level) => `${">".repeat(6 - level)}${line}`).join(
    "\n",
  );
  const started = performance.now();
  for (let i = 0; i < 20; i++) renderInstructions(input);
  expect(performance.now() - started).toBeLessThan(500);
  expect(renderInstructions("> **a**\n\n**b**")).toBe("<p>&gt; **a**</p><p><strong>b</strong></p>");
  // An HTML link open at the edge of a quote decides whether the next address is a link.
  const address = "\n\nhttps://example.com";
  const closed = 'Click <a href="x">here\n\n> or here</a>';
  const open = '> Click <a href="x">here';
  expect(renderInstructions(closed + address)).toContain('<a href="https://example.com/"');
  expect(renderInstructions(open + address)).not.toContain("<a href");
});
