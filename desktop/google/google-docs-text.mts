// Adapted from upstream revision 022b68a8. Copyright (c) 2026 Lovecast Inc. See LICENSE.
// A Google Doc's structure as text: headings, lists and tables kept as Markdown, open suggestions
// marked inline, and the doc's exact text with its positions, so edits name text instead of indexes.
import { z } from "zod";
const ElementFields = z.object({
  startIndex: z.number().optional(),
  endIndex: z.number().optional(),
  paragraph: z.object({
    elements: z.array(z.object({
      startIndex: z.number().optional(),
      textRun: z.object({
        content: z.string().optional(),
        suggestedInsertionIds: z.array(z.string()).optional(),
        suggestedDeletionIds: z.array(z.string()).optional()
      }).optional()
    })).optional(),
    paragraphStyle: z.object({ namedStyleType: z.string().optional() }).optional(),
    bullet: z.object({
      listId: z.string().optional(),
      nestingLevel: z.number().optional()
    }).optional()
  }).optional(),
});
type DocElement = z.output<typeof ElementFields> & {
  table?: { tableRows?: { tableCells?: { content?: DocElement[] }[] }[] }
};
const ElementSchema: z.ZodType<DocElement> = ElementFields.extend({
  get table() {
    const cell = z.object({ content: z.array(ElementSchema).optional() });
    const row = z.object({ tableCells: z.array(cell).optional() });
    return z.object({ tableRows: z.array(row).optional() }).optional();
  },
});
type DocPart = NonNullable<NonNullable<DocElement['paragraph']>['elements']>[number];
const Segment = z.lazy(() => z.object({ content: z.array(ElementSchema).default([]) }));
const DocumentTabSchema = z.lazy(() => z.object({
  body: Segment.optional(),
  headers: z.record(z.string(), Segment).optional(),
  footers: z.record(z.string(), Segment).optional(),
  footnotes: z.record(z.string(), Segment).optional(),
  lists: z.record(z.string(), z.object({ listProperties: z.object({ nestingLevels: z.array(z.object({ glyphType: z.string().optional() })).optional() }).optional() })).optional()
}));
const TabFields = z.object({
  tabProperties: z.object({
    tabId: z.string().optional(),
    title: z.string().optional()
  }).optional(),
  documentTab: DocumentTabSchema.optional(),
});
type DocTab = z.output<typeof TabFields> & { childTabs?: DocTab[] };
const TabSchema: z.ZodType<DocTab> = TabFields.extend({
  get childTabs() { return z.array(TabSchema).optional(); }
});
export const DocumentSchema = z.lazy(() => z.object({
  documentId: z.string(),
  title: z.string().default(""),
  tabs: z.array(TabSchema).default([]),
  body: Segment.optional()
}));
/** Every tab, children after their parent, as one list. */
export function flatTabs(doc: z.output<typeof DocumentSchema>) {
  const all: DocTab[] = [];
  const walk = (tabs: DocTab[]) => {
    for (const tab of tabs) {
      all.push(tab);
      walk(tab.childTabs ?? []);
    }
  };
  walk(doc.tabs.length ? doc.tabs : [{ documentTab: { body: doc.body } }]);
  return all;
}
const NUMBERED = /DECIMAL|ALPHA|ROMAN/;
/** The doc as Markdown-like text, and how many open suggestions it has. */
export function renderDocument(doc: z.output<typeof DocumentSchema>) {
  const suggestions = new Set<string>();
  const tabs = flatTabs(doc);
  const parts = tabs.map((tab) => {
    const lists = tab.documentTab?.lists ?? {};
    const runText = (run: NonNullable<DocPart["textRun"]>) => {
      const content = (run.content ?? "").replace(/\n$/, "");
      for (const id of [...run.suggestedInsertionIds ?? [], ...run.suggestedDeletionIds ?? []]) {
        suggestions.add(id);
      }
      return run.suggestedDeletionIds?.length ? `[-${content}-]` : run.suggestedInsertionIds?.length ? `[+${content}+]` : content;
    };
    const paragraphText = (element: DocElement) => (element.paragraph?.elements ?? []).map((part) => part.textRun ? runText(part.textRun) : "").join("").replaceAll(String.fromCharCode(11), "\n");
    const render = (content: DocElement[]): string[] => content.flatMap((element) => {
      if (element.table) {
        const rows = (element.table.tableRows ?? []).map((row) => `| ${(row.tableCells ?? []).map((cell) => render(cell.content ?? []).join(" ").replace(/\|/g, "\\|")).join(" | ")} |`);
        const width = (element.table.tableRows?.[0]?.tableCells ?? []).length;
        return rows.length ? [
          rows[0] ?? "",
          `|${" --- |".repeat(width)}`,
          ...rows.slice(1)
        ] : [];
      }
      if (!element.paragraph) {
        return [];
      }
      const text = paragraphText(element);
      const style = element.paragraph.paragraphStyle?.namedStyleType ?? "";
      const heading = /^HEADING_(\d)$/.exec(style)?.[1];
      const bullet = element.paragraph.bullet;
      if (bullet) {
        const level = bullet.nestingLevel ?? 0;
        const glyph = lists[bullet.listId ?? ""]?.listProperties?.nestingLevels?.[level]?.glyphType;
        return [`${"  ".repeat(level)}${glyph && NUMBERED.test(glyph) ? "1." : "-"} ${text}`];
      }
      return [heading ? `${"#".repeat(Number(heading))} ${text}` : style === "TITLE" ? `# ${text}` : text];
    });
    const body = render(tab.documentTab?.body?.content ?? []).join("\n");
    const title = tab.tabProperties?.title;
    return tabs.length > 1 && title ? `=== Tab: ${title} ===\n${body}` : body;
  });
  return {
    text: parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim(),
    suggestions: suggestions.size
  };
}
/** The exact text of every body, header, footer and footnote, as Google matches against it. */
export function documentTexts(doc: z.output<typeof DocumentSchema>) {
  const texts: {tabId?: string; text: string; at: number[]; body: boolean}[] = [];
  for (const tab of flatTabs(doc)) {
    const tabId = tab.tabProperties?.tabId;
    const segments = [{
      content: tab.documentTab?.body?.content ?? [],
      body: true
    }, ...[
      tab.documentTab?.headers,
      tab.documentTab?.footers,
      tab.documentTab?.footnotes
    ].flatMap((group) => Object.values(group ?? {}).map((segment) => ({
      content: segment.content,
      body: false
    })))];
    for (const segment of segments) {
      const collect = (content: DocElement[]) => {
        for (const element of content) {
          for (const row of element.table?.tableRows ?? []) {
            for (const cell of row.tableCells ?? []) {
              collect(cell.content ?? []);
            }
          }
          const found: typeof texts[number] = {
            ...tabId ? { tabId } : {},
            text: "",
            at: [],
            body: segment.body
          };
          for (const part of element.paragraph?.elements ?? []) {
            const content = part.textRun?.content ?? "";
            found.text += content;
            for (let i = 0; i < content.length; i++) {
              found.at.push((part.startIndex ?? 0) + i);
            }
          }
          if (found.text) {
            texts.push(found);
          }
        }
      };
      collect(segment.content);
    }
  }
  return texts;
}
/** Where `needle` occurs in the doc's paragraphs, without overlaps. */
export function findInDocument(texts: ReturnType<typeof documentTexts>, needle: string, matchCase: boolean) {
  if (!needle) return [];
  const fold = (value: string) => matchCase ? value : value.toLowerCase();
  const wanted = fold(needle);
  const found = [];
  for (const text of texts) {
    const haystack = fold(text.text);
    for (let at = haystack.indexOf(wanted); at >= 0; at = haystack.indexOf(wanted, at + wanted.length)) {
      found.push({
        text,
        start: at
      });
    }
  }
  return found;
}
