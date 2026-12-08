import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMarkdownMath } from "../src/markdownMath.js";

const literal = String.raw`Keep \(x\) and \[y\] as typed.`;
const prose = String.raw`Outside \(z\).`;

for (const marker of ["`", "~"]) {
  test(`only a matching fence at least as long as the opener ends a ${marker} code block`, () => {
    const other = marker === "`" ? "~" : "`";
    const block = [
      marker.repeat(4) + "markdown",
      marker.repeat(3),
      literal,
      other.repeat(4),
      literal,
      marker.repeat(4) + " more text",
      literal,
      "  " + marker.repeat(5) + "  ",
    ].join("\r\n");
    assert.equal(normalizeMarkdownMath(block + "\r\n" + prose), block + "\r\nOutside $z$.");
  });
}

test("preserves an unfinished streamed code block through the end of the message", () => {
  const block = ["````markdown", "```", literal].join("\n");
  assert.equal(normalizeMarkdownMath(prose + "\n" + block), "Outside $z$.\n" + block);
});

test("respects Markdown container and indentation rules when locating code", () => {
  const block = ["~~~markdown", "    ~~~", literal, "~~~"].join("\n");
  const quote = ["> ~~~text", "> " + literal, "> ~~~"].join("\n");
  const message = [block, quote, prose].join("\n\n");
  assert.equal(normalizeMarkdownMath(message), [block, quote, "Outside $z$."].join("\n\n"));
});

test("preserves literal math in an inline code span with embedded backticks", () => {
  const span = "``show ` " + literal + "``";
  assert.equal(normalizeMarkdownMath(span + " " + prose), span + " Outside $z$.");
});
