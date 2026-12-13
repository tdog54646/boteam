import { parseFileReference } from "../shared/file-preview-rules.mts";

// Code spans are limited to 240 characters. Index each candidate at directory
// boundaries once. A null entry is ambiguous and must be verified by the author.
function bySuffix(files: Set<string>) {
  const paths = new Map<string, string | null>();
  for (const file of files) {
    for (let i = file.indexOf("/", Math.max(0, file.length - 241)); i !== -1; i = file.indexOf("/", i + 1)) {
      const name = file.slice(i + 1);
      paths.set(name, paths.has(name) ? null : file);
    }
  }
  return paths;
}

export function inlineFiles(text: string, knownFiles?: Iterable<string>) {
  const files = new Set([...knownFiles || []].filter(path => typeof path === "string"));
  for (const [, href] of text.matchAll(/(?<!!)\[[^[\]\n]*\]\(([^)\s]+)\)/g)) {
    if (!href) continue;
    const ref = parseFileReference(href);
    if (ref) files.add(ref.path);
  }
  const references = new Map<string, string>(), unresolved = new Set<string>();
  let suffixes: ReturnType<typeof bySuffix> | undefined;
  for (const [, code] of text.matchAll(/(?<!`)`([^`\n]{1,240})`(?!`)/g)) {
    if (!code) continue;
    const ref = parseFileReference(code);
    if (!ref || references.has(ref.path) || unresolved.has(ref.path)) continue;
    const path = ref.path;
    if (files.has(path)) { references.set(path, path); continue; }
    if (/^(?:\/|~\/|\.\.\/|[a-z]:[\\/])/i.test(path) || !/\.[a-z0-9]{1,8}$/i.test(path)) continue;
    suffixes ??= bySuffix(files);
    const match = suffixes.get(path.replace(/^\.\//, ""));
    if (match) references.set(path, match);
    else if (unresolved.size < 64 && (path.includes("/") || ref.line || match === null)) unresolved.add(path);
  }
  return { references, pending: [...unresolved].join("\n") };
}
