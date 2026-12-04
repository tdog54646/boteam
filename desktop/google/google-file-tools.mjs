import {z} from 'zod'
import {readDoc,createDoc,appendDoc,replaceInDoc,commentOnDoc} from './google-docs.mjs'
import {readSheet,createSheet,writeSheet,appendSheet,upsertSheet} from './google-sheets.mjs'

const title=z.string().trim().min(1).max(1024)
const ref=z.string().trim().min(1).max(2048).describe('Google file ID or link.')
const markdown=z.string().max(4*1024*1024)
const tab=z.string().trim().min(1).max(200).optional()
const range=z.string().trim().regex(/^[A-Za-z]{0,3}\d*(:[A-Za-z]{0,3}\d*)?$/).refine(value=>/[A-Za-z\d]/.test(value)).describe('Cell or A1 range, e.g. A1:F50. Supply the tab separately.')
const values=z.array(z.array(z.union([z.string().max(50_000),z.number(),z.boolean(),z.null()])).max(1000)).min(1).max(20_000)
const sheetRows={ref,tab,values,formulas:z.boolean().optional().describe('Set true only to enter formulas intentionally.')}
const pairs=z.array(z.strictObject({old:z.string().min(1).max(10_000),new:z.string().max(10_000)})).min(1).max(500)
const methods=[
  ['docs_read','Read a Google Doc, including open comments and suggestions. Use nextOffset to continue.',['documents','driveRead'],{ref,offset:z.number().int().nonnegative().optional()},readDoc],
  ['docs_create','Create a Google Doc from Markdown in My Drive or the specified folder.',['drive'],{title,markdown,folder:ref.optional()},createDoc],
  ['docs_append','Append formatted Markdown as a new paragraph at the end of a Google Doc.',['documents'],{ref,markdown:markdown.min(1)},appendDoc],
  ['docs_replace','Replace exact text after checking all pairs against the current document. Use suggest for owner review, all for repeated text.',['documents'],{ref,pairs,all:z.boolean().optional(),matchCase:z.boolean().optional(),suggest:z.boolean().optional()},replaceInDoc],
  ['docs_comment','Comment on a Google Doc. To anchor the comment, give an exact, unique quote as on.',['documents'],{ref,text:z.string().trim().min(1).max(1900),on:z.string().min(1).max(10_000).optional()},commentOnDoc],
  ['sheets_create','Create a new Google spreadsheet.',['spreadsheets'],{title},(api,args)=>createSheet(api,args.title)],
  ['sheets_read','Read a tab or cell range from a Google spreadsheet. Includes tab names and origin.',['spreadsheets'],{ref,tab,range:range.optional()},readSheet],
  ['sheets_write','Write a table of rows at an A1 cell or range in a Google spreadsheet.',['spreadsheets'],{...sheetRows,range},writeSheet],
  ['sheets_append','Append rows after existing spreadsheet data.',['spreadsheets'],sheetRows,appendSheet],
  ['sheets_upsert','Update matching rows or append new rows by a header name or column letter.',['spreadsheets'],{...sheetRows,key:z.string().trim().min(1).max(200)},upsertSheet],
]

export function hasGoogleScope(scopes,name) {
  return name==='driveRead' ? scopes.includes('drive') || scopes.includes('drive.readonly') : scopes.includes(name)
}

export function googleFileTools(accounts,run,readOnly) {
  return methods.flatMap(([name,description,required,fields,operation])=>{
    if(readOnly && !name.endsWith('_read'))return []
    const eligible=accounts.filter(row=>required.every(s=>hasGoogleScope(row.scopes,s))).map(row=>row.email)
    if(!eligible.length)return []
    const schema=z.strictObject({...fields,account:z.enum(eligible).optional().describe('Bound Google account. Defaults to the first selected account.')})
    const inputSchema=z.toJSONSchema(schema)
    delete inputSchema.$schema
    return [{definition:{name:'bot_google_'+name,description,inputSchema}, async call(raw) {
      const args=schema.parse(raw)
      if(Buffer.byteLength(JSON.stringify(args))>4*1024*1024)throw new Error('Google 文件请求超过大小限制。')
      // An unanchored Docs comment is created by Drive; its write permission is checked before any request.
      const needed=name==='docs_comment' && !args.on ? [...required,'drive'] : required
      return run(args.account || eligible[0],needed,api=>operation(api,args))
    }}]
  })
}
