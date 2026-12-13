import { fromMarkdown } from "mdast-util-from-markdown";

import type { Root, RootContent } from "mdast";

function transformProse(segment: string) {
  return segment
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `\n$$\n${body.trim()}\n$$\n`)
    .replace(/\\\(([^\n]+?)\\\)/g, (_m, body: string) => `$${body.trim()}$`)
    .replace(
      /^([ \t]*)\$\$([^\n$]+?)\$\$[ \t]*$/gm,
      (_m, indent: string, body: string) => `\n${indent}$$\n${indent}${body.trim()}\n${indent}$$\n`,
    );
}

export function normalizeMarkdownMath(input: string) {
  if (typeof input !== "string" || !input) return "";
  if (!input.includes("$$") && !input.includes("\\[") && !input.includes("\\(")) return input;
  if (!/`|~~~| {4}|\t/.test(input)) return transformProse(input);

  const parts: string[] = [];
  let lastIndex = 0;
  function preserveCode(node: Root | RootContent) {
    if (node.type === "code" || node.type === "inlineCode") {
      const { start, end } = node.position!;
      parts.push(transformProse(input.slice(lastIndex, start.offset)), input.slice(start.offset, end.offset));
      lastIndex = end.offset!;
    } else {
      if ("children" in node) node.children?.forEach(preserveCode);
    }
  }
  preserveCode(fromMarkdown(input));
  parts.push(transformProse(input.slice(lastIndex)));
  return parts.join("");
}
