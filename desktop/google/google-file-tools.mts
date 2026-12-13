import {z} from 'zod'
import type { GoogleFileApi, RunGoogleFileTool } from '../bot-service-types.mts'
import {readDoc,createDoc,appendDoc,replaceInDoc,commentOnDoc} from './google-docs.mts'
import {readSheet,createSheet,writeSheet,appendSheet,upsertSheet} from './google-sheets.mts'

const title=z.string().trim().min(1).max(1024)
const ref=z.string().trim().min(1).max(2048).describe('Google file ID or link.')
const markdown=z.string().max(4*1024*1024)
const tab=z.string().trim().min(1).max(200).optional()
const range=z.string().trim().regex(/^[A-Za-z]{0,3}\d*(:[A-Za-z]{0,3}\d*)?$/).refine(value=>/[A-Za-z\d]/.test(value)).describe('Cell or A1 range, e.g. A1:F50. Supply the tab separately.')
const values=z.array(z.array(z.union([z.string().max(50_000),z.number(),z.boolean(),z.null()])).max(1000)).min(1).max(20_000)
const sheetRows={ref,tab,values,formulas:z.boolean().optional().describe('Set true only to enter formulas intentionally.')}
const pairs=z.array(z.strictObject({old:z.string().min(1).max(10_000),new:z.string().max(10_000)})).min(1).max(500)
// Own each operation's input schema here. The same schema describes the tool
// to the model, validates untrusted calls and determines the handler argument.
const inputs = {
  docs_read: z.strictObject({ref,offset:z.number().int().nonnegative().optional()}),
  docs_create: z.strictObject({title,markdown,folder:ref.optional()}),
  docs_append: z.strictObject({ref,markdown:markdown.min(1)}),
  docs_replace: z.strictObject({ref,pairs,all:z.boolean().optional(),matchCase:z.boolean().optional(),suggest:z.boolean().optional()}),
  docs_comment: z.strictObject({ref,text:z.string().trim().min(1).max(1900),on:z.string().min(1).max(10_000).optional()}),
  sheets_create: z.strictObject({title}),
  sheets_read: z.strictObject({ref,tab,range:range.optional()}),
  sheets_write: z.strictObject({...sheetRows,range}),
  sheets_append: z.strictObject(sheetRows),
  sheets_upsert: z.strictObject({...sheetRows,key:z.string().trim().min(1).max(200)}),
}
type Method = keyof typeof inputs
export type FileArgs<K extends Method> = z.output<typeof inputs[K]>
type Binding = {email: string; scopes: readonly string[]}

export function hasGoogleScope(scopes: readonly string[], name: string) {
  return name === 'driveRead' ? scopes.includes('drive') || scopes.includes('drive.readonly') : scopes.includes(name)
}

function method<K extends Method>(name: K, description: string, required: string[],
  operation: (api: GoogleFileApi, args: FileArgs<K>) => Promise<unknown>) {
  return (accounts: Binding[], run: RunGoogleFileTool, readOnly: boolean) => {
    if (readOnly && !name.endsWith('_read')) return []
    const eligible = accounts.filter(row => required.every(s => hasGoogleScope(row.scopes, s))).map(row => row.email)
    const [first] = eligible
    if (first === undefined) return []
    const schema = inputs[name].extend({
      account: z.enum(eligible).optional().describe('Bound Google account. Defaults to the first selected account.'),
    })
    const inputSchema = z.toJSONSchema(schema)
    delete inputSchema.$schema
    const definition = {name: 'bot_google_' + name, description, inputSchema}
    return [{definition, async call(raw: unknown) {
      // Extending a union of Zod schemas loses the generic method key.
      const args = schema.parse(raw) as FileArgs<K> & {account?: string}
      if (Buffer.byteLength(JSON.stringify(args)) > 4 * 1024 * 1024) throw new Error('Google 文件请求超过大小限制。')
      // Drive writes an unanchored Docs comment. Check its write permission first.
      const needed = name === 'docs_comment' && !('on' in args && args.on) ? [...required, 'drive'] : required
      return run(args.account || first, needed, api => operation(api, args))
    }}]
  }
}

const methods = [
  method('docs_read', 'Read a Google Doc, including open comments and suggestions. Use nextOffset to continue.', ['documents','driveRead'], readDoc),
  method('docs_create', 'Create a Google Doc from Markdown in My Drive or the specified folder.', ['drive'], createDoc),
  method('docs_append', 'Append formatted Markdown as a new paragraph at the end of a Google Doc.', ['documents'], appendDoc),
  method('docs_replace', 'Replace exact text after checking all pairs against the current document. Use suggest for owner review, all for repeated text.', ['documents'], replaceInDoc),
  method('docs_comment', 'Comment on a Google Doc. To anchor the comment, give an exact, unique quote as on.', ['documents'], commentOnDoc),
  method('sheets_create', 'Create a new Google spreadsheet.', ['spreadsheets'], (api,args)=>createSheet(api,args.title)),
  method('sheets_read', 'Read a tab or cell range from a Google spreadsheet. Includes tab names and origin.', ['spreadsheets'], readSheet),
  method('sheets_write', 'Write a table of rows at an A1 cell or range in a Google spreadsheet.', ['spreadsheets'], writeSheet),
  method('sheets_append', 'Append rows after existing spreadsheet data.', ['spreadsheets'], appendSheet),
  method('sheets_upsert', 'Update matching rows or append new rows by a header name or column letter.', ['spreadsheets'], upsertSheet),
]
export function googleFileTools(accounts: Binding[], run: RunGoogleFileTool, readOnly: boolean) {
  return methods.flatMap(build => build(accounts, run, readOnly))
}
