import { fromMarkdown } from "mdast-util-from-markdown";

function transformProse(segment) {
  return segment
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body) => `\n$$\n${body.trim()}\n$$\n`)
    .replace(/\\\(([^\n]+?)\\\)/g, (_m, body) => `$${body.trim()}$`)
    .replace(
      /^([ \t]*)\$\$([^\n$]+?)\$\$[ \t]*$/gm,
      (_m, indent, body) => `\n${indent}$$\n${indent}${body.trim()}\n${indent}$$\n`,
    );
}

export function normalizeMarkdownMath(input) {
  if (typeof input !== "string" || !input) return "";
  if (!input.includes("$$") && !input.includes("\\[") && !input.includes("\\(")) return input;
  if (!/`|~~~| {4}|\t/.test(input)) return transformProse(input);

  const parts = [];
  let lastIndex = 0;
  function preserveCode(node) {
    if (node.type === "code" || node.type === "inlineCode") {
      const { start, end } = node.position;
      parts.push(transformProse(input.slice(lastIndex, start.offset)), input.slice(start.offset, end.offset));
      lastIndex = end.offset;
    } else {
      node.children?.forEach(preserveCode);
    }
  }
  preserveCode(fromMarkdown(input));
  parts.push(transformProse(input.slice(lastIndex)));
  return parts.join("");
}
