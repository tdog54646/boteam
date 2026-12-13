// Adapted from upstream revision 022b68a8. Copyright (c) 2026 Lovecast Inc. See LICENSE.
// Drive files as the Drive, Docs and Sheets commands name them: an id or any Google link to one,
// a folder also by its name, and one summary shape for every answer.
import type { GoogleFileApi } from "../bot-service-types.mts";
import { z } from "zod";
import { parseGoogleJson } from "./google-api.mts";
export const DRIVE = "https://www.googleapis.com/drive/v3";
export const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const FOLDER_TYPE = "application/vnd.google-apps.folder";
export const DOC_TYPE = "application/vnd.google-apps.document";
export const FILE_FIELDS = "id,name,mimeType,modifiedTime,size,owners(displayName,emailAddress),webViewLink,parents";
export const DriveFileSchema = z.lazy(() => z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.string().optional(),
  size: z.string().optional(),
  owners: z.array(z.object({
    displayName: z.string().optional(),
    emailAddress: z.string().optional()
  })).optional(),
  webViewLink: z.string().optional(),
  parents: z.array(z.string()).optional()
}));
// Drive ids are long; a short word is a folder's name, never an id.
const ID = /^[A-Za-z0-9_-]{19,}$/;
const LINKED_ID = [
  /\/(?:document|spreadsheets|presentation|drawings|forms|file)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)/,
  /\/folders\/([A-Za-z0-9_-]+)/,
  /[?&]id=([A-Za-z0-9_-]+)/
];
/** The id in a Drive, Docs or Sheets link, or the id itself; null for anything else. */
export function driveIdOf(ref: string) {
  const trimmed = ref.trim();
  if (/^https:\/\/(docs|drive|sheets)\.google\.com\//.test(trimmed)) {
    for (const pattern of LINKED_ID) {
      const id = pattern.exec(trimmed)?.[1];
      if (id) {
        return id;
      }
    }
    throw new Error("That Google link has no file id that can be used. Use the id `bot_google_read (drive_search)` prints.");
  }
  return ID.test(trimmed) ? trimmed : null;
}
/** A file's id from its id or link. */
export function requireDriveId(ref: string, what = "file") {
  const id = driveIdOf(ref);
  if (!id) {
    throw new Error(`"${ref.trim().slice(0, 80)}" isn't a Google ${what} id or link. \`bot_google_read (drive_search) <words>\` finds one.`);
  }
  return id;
}
export const driveQuoted = (text: string) => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
/** Drive's own options for files in shared drives too. */
export function allDrives(url: URL) {
  url.searchParams.set("supportsAllDrives", "true");
  return url;
}
export async function getDriveFile(api: GoogleFileApi, id: string) {
  const url = allDrives(new URL(`${DRIVE}/files/${encodeURIComponent(id)}`));
  url.searchParams.set("fields", FILE_FIELDS);
  const file = await api.find("drive", url.toString(), parseGoogleJson(DriveFileSchema));
  if (!file) {
    throw new Error(`No Drive file ${id} that ${api.email} can see. Check the id, or whether it was shared with this account.`);
  }
  return file;
}
/** A folder by id, link, name, or "root" for My Drive; a name matching several is refused. */
export async function resolveFolder(api: GoogleFileApi, ref: string) {
  const trimmed = ref.trim();
  if (/^(root|my drive)$/i.test(trimmed)) {
    return {
      id: "root",
      name: "My Drive"
    };
  }
  const id = driveIdOf(trimmed);
  if (id) {
    const file = await getDriveFile(api, id);
    if (file.mimeType !== FOLDER_TYPE) {
      throw new Error(`${inlineName(file.name)} is a file, not a folder.`);
    }
    return {
      id: file.id,
      name: file.name
    };
  }
  const url = allDrives(new URL(`${DRIVE}/files`));
  url.searchParams.set("q", `mimeType = '${FOLDER_TYPE}' and name = ${driveQuoted(trimmed)} and trashed = false`);
  url.searchParams.set("fields", "files(id,name)");
  url.searchParams.set("pageSize", "5");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  url.searchParams.set("corpora", "allDrives");
  const found = await api.get("drive", url.toString(), parseGoogleJson(z.object({ files: z.array(z.object({
    id: z.string(),
    name: z.string()
  })).default([]) })));
  const [only, ...others] = found.files;
  if (!only) {
    throw new Error(`No folder named "${inlineName(trimmed)}" in ${api.email}'s Drive. \`bot_google_read (drive_search)\` finds it.`);
  }
  if (others.length > 0) {
    throw new Error(`Several folders are named "${inlineName(trimmed)}": ${found.files.map((folder) => folder.id).join(", ")}. Pass the id.`);
  }
  return only;
}
const inlineName = (name: string) => name.replace(/[\r\n"]+/g, " ").slice(0, 120);
/** One multipart body: the file's details as JSON, then its bytes. */
export function multipart(metadata: object, media: {contentType: string; body: Uint8Array}) {
  const boundary = `boteam-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const head = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${media.contentType}`,
    "",
    ""
  ].join("\r\n");
  return {
    body: new Uint8Array(Buffer.concat([
      Buffer.from(head),
      media.body,
      Buffer.from(`\r\n--${boundary}--`)
    ])),
    contentType: `multipart/related; boundary=${boundary}`
  };
}
