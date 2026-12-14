import {z} from 'zod'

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
export const inputs = {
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
export type Method = keyof typeof inputs
export type FileArgs<K extends Method> = z.output<typeof inputs[K]>
