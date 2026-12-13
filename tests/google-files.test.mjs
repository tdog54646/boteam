import assert from 'node:assert/strict'
import test from 'node:test'
import {appendDoc,replaceInDoc,commentOnDoc} from '../desktop/google/google-docs.mts'
import {cellsForInput,upsertSheet} from '../desktop/google/google-sheets.mts'

const ref='a_test_document_or_sheet_id'
function googleDoc(text,send) {
  return {email:'internal@example.test',send,async find(_,url,read){
    assert.equal(new URL(url).searchParams.get('suggestionsViewMode'),'SUGGESTIONS_INLINE')
    const body={content:[{startIndex:1,endIndex:text.length+2,paragraph:{elements:[{startIndex:1,textRun:{content:text+'\n'}}]}}]}
    return read({documentId:ref,title:'Fixture',tabs:[{tabProperties:{tabId:'tab1',title:'Fixture'},documentTab:{body}}]})
  }}
}

test('ambiguous and missing document edits leave the document intact; suggestions use one batch',async()=>{
  const batches=[]
  const api=googleDoc('Today Today',async(_,req,read)=>{
    batches.push(req.json)
    return read({replies:[{replaceAllText:{occurrencesChanged:2}}]})
  })
  for(const pairs of [[{old:'Today',new:'Wednesday'}],[{old:'Today Today',new:'Today'},{old:'Tuesday',new:'Friday'}]])
    await assert.rejects(replaceInDoc(api,{ref,pairs}),/Nothing changed/)
  assert.equal(batches.length,0)
  const result=await replaceInDoc(api,{ref,pairs:[{old:'Today',new:'Wednesday'}],all:true,suggest:true})
  assert.equal(batches.length,1);assert.match(result.done,/Suggested 2 changes/)
  assert.equal(batches[0].writeControl.writeMode,'SUGGEST')
})

test('Markdown append targets the first tab and an unsaved anchored comment reports failure',async()=>{
  const requests=[]
  const api=googleDoc('The only quote',async(_,req,read)=>{
    requests.push(...req.json.requests)
    return read({commentUpdateState:'NONE_SAVED',replies:[]})
  })
  await appendDoc(api,{ref,markdown:'## Tuesday\n\n**Done**'})
  assert.ok(requests.some(r=>r.insertText?.location.tabId==='tab1'))
  assert.ok(requests.some(r=>r.updateTextStyle?.textStyle.bold))
  assert.ok(requests.some(r=>r.updateParagraphStyle?.paragraphStyle.namedStyleType==='HEADING_2'))
  await assert.rejects(commentOnDoc(api,{ref,on:'only',text:'Review'}),/didn't save the comment/)
  assert.deepEqual(requests.at(-1).insertComment.range,{startIndex:5,endIndex:9,tabId:'tab1'})
})

test('Sheets keeps literal formula-looking text and signed numbers, and keyed updates respect the actual tab origin',async()=>{
  const values=[['=SUM(A1)','-1.5','+001','@handle','-text',true,null,3]]
  assert.deepEqual(cellsForInput(values,false),[["'=SUM(A1)",'-1.5','+001',"'@handle","'-text",true,null,3]])
  assert.deepEqual(cellsForInput(values,true),values)
  const requests=[]
  const api={email:'internal@example.test',async find(_,url,read){
    return read({spreadsheetId:ref,properties:{title:'Fixture'},sheets:[{properties:{title:"O'Brien"}}]})
  },async get(_,url,read){
    assert.ok(decodeURIComponent(url).endsWith("/values/'O''Brien'"))
    return read({range:"'O''Brien'!B3:C4",values:[['ID','Name'],['123','Old']]})
  },async send(_,request,read){
    requests.push(request);return read({})
  }}
  const common={ref,tab:"o'brien",key:'ID'}
  await assert.rejects(upsertSheet(api,{...common,values:[['','Missing']]}),/no value in the key column/)
  assert.equal(requests.length,0)
  const result=await upsertSheet(api,{...common,values:[['ID','Name'],['123','New'],['124','=formula']]})
  assert.deepEqual(requests[0].json.data,[{range:"'O''Brien'!B4",values:[['123','New']]}])
  assert.deepEqual(requests[1].json.values,[['124',"'=formula"]])
  assert.equal(result.done,'Updated 1, added 1')
})

test('keyed Sheets writes keep the first exact match and never treat the header as data', async () => {
  const writes = []
  const api = {
    email: 'test@example.test',
    async find(_, url, read) {
      return read({spreadsheetId: ref, properties: {title:'Fixture'}, sheets: [{properties: {title: 'Test'}}]})
    },
    async get(_, url, read) {
      return read({range: 'Test!C8:D12', values: [['ID','Name'], [' 01 ', 'First'], ['01','Duplicate'], [1,'Numeric'], [true,'Flag']]})
    },
    async send(_, request, read) { writes.push(request.json); return read({}) },
  }
  const values = [['01','One'], ['1','Two'], [true,'Three'], ['01','Four'], ['ID','Five']]
  await upsertSheet(api,{ref,key:'ID',values})
  assert.deepEqual(writes[0].data.map(row => row.range), ["'Test'!C9", "'Test'!C11", "'Test'!C12", "'Test'!C9"])
  assert.deepEqual(writes[1].values, [['ID','Five']])
})
