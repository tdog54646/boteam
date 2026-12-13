// Adapted from upstream revision 022b68a8. Copyright (c) 2026 Lovecast Inc. See LICENSE.
// `bot_google_docs_read|create|append|replace|comment`. Edits use exact text.
// A fresh read must find exactly one occurrence unless --all is set. With --suggest, edits land as suggestions the doc's owner accepts or rejects in Docs.
import type { GoogleFileApi } from "../bot-service-types.mts";
import type { FileArgs } from "./google-file-tools.mts";
import { z } from "zod";
import { pageOfText, parseGoogleJson } from "./google-api.mts";
import { appendRequests } from "./google-docs-markdown.mts";
import { commentsInBudget, openComments } from "./google-docs-comments.mts";
import { documentTexts, DocumentSchema, findInDocument, renderDocument } from "./google-docs-text.mts";
import { allDrives, DOC_TYPE, DRIVE, DRIVE_UPLOAD, DriveFileSchema, multipart, requireDriveId, resolveFolder } from "./google-drive-files.mts";
const DOCS = "https://docs.googleapis.com/v1/documents";
// Docs' line break inside a paragraph (Shift+Enter).
const VERTICAL_TAB = String.fromCharCode(11);
const docLink = (id: string) => `https://docs.google.com/document/d/${id}/edit`;
async function getDocument(api: GoogleFileApi, ref: string) {
  const id = requireDriveId(ref, "doc");
  const url = new URL(`${DOCS}/${encodeURIComponent(id)}`);
  url.searchParams.set("includeTabsContent", "true");
  url.searchParams.set("suggestionsViewMode", "SUGGESTIONS_INLINE");
  const doc = await api.find("docs", url.toString(), parseGoogleJson(DocumentSchema));
  if (!doc) {
    throw new Error(`No doc ${id} that ${api.email} can see.`);
  }
  return doc;
}
export async function readDoc(api: GoogleFileApi, args: FileArgs<"docs_read">) {
  const doc = await getDocument(api, args.ref);
  const laterPage = (args.offset ?? 0) > 0;
  // Later pages show no comments, so one comment page is enough for their count.
  const [rendered, { comments, more }] = await Promise.all([Promise.resolve(renderDocument(doc)), openComments(api, doc.documentId, laterPage ? 1 : undefined)]);
  const page = pageOfText(rendered.text, args.offset);
  return {
    account: api.email,
    id: doc.documentId,
    title: doc.title,
    link: docLink(doc.documentId),
    text: page.text,
    ...page.nextOffset !== undefined || laterPage ? { part: {
      from: Math.min(args.offset ?? 0, page.total),
      to: page.nextOffset ?? page.total,
      of: page.total
    } } : {},
    ...page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {},
    suggestions: rendered.suggestions,
    // Later pages repeat no comments: the first page already showed what fits.
    comments: laterPage ? [] : commentsInBudget(comments),
    openComments: comments.length,
    ...more ? { moreComments: true } : {}
  };
}
/** A new doc from Markdown, through Drive's own Markdown import. */
export async function createDoc(api: GoogleFileApi, args: FileArgs<"docs_create"> & {askedBy?: string}) {
  const folder = args.folder ? await resolveFolder(api, args.folder) : undefined;
  const url = allDrives(new URL(`${DRIVE_UPLOAD}/files`));
  url.searchParams.set("uploadType", "multipart");
  url.searchParams.set("fields", "id,name,mimeType,webViewLink");
  const file = await api.send("drive", {
    method: "POST",
    url: url.toString(),
    raw: multipart({
      name: args.title,
      mimeType: DOC_TYPE,
      ...folder ? { parents: [folder.id] } : {},
      ...args.askedBy ? { description: args.askedBy } : {}
    }, {
      body: Buffer.from(args.markdown, "utf8"),
      contentType: "text/markdown"
    })
  }, parseGoogleJson(DriveFileSchema));
  return {
    account: api.email,
    id: file.id,
    title: file.name,
    link: file.webViewLink ?? docLink(file.id),
    done: "Created",
    ...folder ? { folder } : {}
  };
}
const BatchSchema = z.lazy(() => z.object({
  replies: z.array(z.object({ replaceAllText: z.object({ occurrencesChanged: z.number().optional() }).optional() })).default([]),
  // A comment request answers 200 even when Google didn't keep the comment; this says which.
  commentUpdateState: z.string().optional()
}));
async function batchUpdate(api: GoogleFileApi, id: string, requests: unknown[], suggest = false) {
  return api.send("docs", {
    method: "POST",
    url: `${DOCS}/${encodeURIComponent(id)}:batchUpdate`,
    json: {
      requests,
      ...suggest ? { writeControl: { writeMode: "SUGGEST" } } : {}
    }
  }, parseGoogleJson(BatchSchema));
}
/** Markdown added at the end of the doc's first tab, as a new paragraph. */
export async function appendDoc(api: GoogleFileApi, args: FileArgs<"docs_append">) {
  const doc = await getDocument(api, args.ref);
  const first = doc.tabs[0];
  const content = (first ? first.documentTab?.body : doc.body)?.content ?? [];
  const last = content.at(-1);
  // The body always ends with a newline; new text goes just before it.
  const endIndex = last?.endIndex ?? 2;
  const lastText = (last?.paragraph?.elements ?? []).map((part) => part.textRun?.content ?? "").join("");
  const tabId = first?.tabProperties?.tabId;
  const requests = appendRequests(args.markdown, endIndex - 1, lastText.trim().length > 0).map((request) => withTab(request, tabId));
  await batchUpdate(api, doc.documentId, requests);
  return written(api, doc, "Added to the end");
}
/** Every range and location in a request, pointed at one tab. */
function withTab(request: unknown, tabId?: string): unknown {
  if (!tabId || typeof request !== "object" || request === null) {
    return request;
  }
  return Object.fromEntries(Object.entries(request).map(([key, value]) => (key === "range" || key === "location") && typeof value === "object" && value !== null ? [key, {
    ...value,
    tabId
  }] : [key, typeof value === "object" ? withTab(value, tabId) : value]));
}
/** Exact find-and-replace in one atomic edit, after checking every old text matches as asked. */
export async function replaceInDoc(api: GoogleFileApi, args: FileArgs<"docs_replace">) {
  const doc = await getDocument(api, args.ref);
  const texts = documentTexts(doc);
  const problems = [];
  for (const [index, pair] of args.pairs.entries()) {
    const label = args.pairs.length > 1 ? `Pair ${index + 1} ("${short(pair.old)}")` : `"${short(pair.old)}"`;
    if (pair.old.includes("\n") || pair.old.includes(VERTICAL_TAB)) {
      problems.push(`${label} spans a line break; replace one paragraph at a time.`);
      continue;
    }
    const count = findInDocument(texts, pair.old, args.matchCase === true).length;
    if (count === 0) {
      problems.push(`${label} isn't in the doc. Copy it exactly from \`bot_google_docs_read\`.`);
    } else if (count > 1 && !args.all) {
      problems.push(`${label} is in the doc ${count} times. Quote more of the text around it, or pass --all.`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Nothing changed. ${problems.join(" ")}`);
  }
  const answer = await batchUpdate(api, doc.documentId, args.pairs.map((pair) => ({ replaceAllText: {
    containsText: {
      text: pair.old,
      matchCase: args.matchCase === true
    },
    replaceText: pair.new
  } })), args.suggest === true);
  const changed = answer.replies.reduce((sum, reply) => sum + (reply.replaceAllText?.occurrencesChanged ?? 0), 0);
  return written(api, doc, `${args.suggest ? "Suggested" : "Made"} ${changed} change${changed === 1 ? "" : "s"}${args.suggest ? "; the owner accepts or rejects them in Docs" : ""}`);
}
/** A comment on the doc, anchored to the quoted text when `on` is given. */
export async function commentOnDoc(api: GoogleFileApi, args: FileArgs<"docs_comment">) {
  const doc = await getDocument(api, args.ref);
  if (!args.on) {
    const url = allDrives(new URL(`${DRIVE}/files/${encodeURIComponent(doc.documentId)}/comments`));
    url.searchParams.set("fields", "id");
    await api.send("drive", {
      method: "POST",
      url: url.toString(),
      json: { content: args.text }
    }, parseGoogleJson(z.object({ id: z.string() })));
    return written(api, doc, "Commented on the doc");
  }
  const found = findInDocument(documentTexts(doc).filter((text) => text.body), args.on, true);
  const [only] = found;
  if (!only || found.length > 1) {
    throw new Error(found.length === 0 ? `"${short(args.on)}" isn't in the doc. Copy it exactly from \`bot_google_docs_read\`.` : `"${short(args.on)}" is in the doc ${found.length} times. Quote more of the text around it.`);
  }
  const startIndex = only.text.at[only.start] ?? 0;
  const endIndex = (only.text.at[only.start + args.on.length - 1] ?? startIndex) + 1;
  const answer = await batchUpdate(api, doc.documentId, [{ insertComment: {
    content: args.text,
    range: {
      startIndex,
      endIndex,
      ...only.text.tabId ? { tabId: only.text.tabId } : {}
    }
  } }]);
  if (answer.commentUpdateState !== "ALL_SAVED") {
    throw new Error(`Google didn't save the comment (${answer.commentUpdateState ?? "no answer"}). Try again.`);
  }
  return written(api, doc, "Commented on the quoted text");
}
const short = (text: string) => text.replace(/\s+/g, " ").slice(0, 60);
const written = (api: GoogleFileApi, doc: z.output<typeof DocumentSchema>, done: string) => ({
  account: api.email,
  id: doc.documentId,
  title: doc.title,
  link: docLink(doc.documentId),
  done
});
