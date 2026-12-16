import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { appendBotJournal, ensureBotHomeTemplate } from '../desktop/bot-home-template.mts'

const bot = { id:'bot-42', name:'白桦', provider:'claude', accountId:'private-account', token:'private-token' }
const december = new Date(2026,11,31,23,59)
const january = new Date(2027,0,1,0,1)

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'boteam-home-template-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  return {root,home:join(root,'白桦')}
}

test('each Bot gets the reference layout with its own identity and a journal for its local month', t => {
  const {home} = fixture(t)
  ensureBotHomeTemplate(home,partial(bot),december)
  assert.deepEqual(readdirSync(home).sort(),['AGENTS.md','CLAUDE.md','MEMORY.md','SOUL.md','bot.json','memory'])
  const read = (name: string) => readFileSync(join(home,name),'utf8')
  assert.equal(read('CLAUDE.md'),'@AGENTS.md\n')
  assert.match(read('AGENTS.md'),/BoTeam/)
  assert.match(read('AGENTS.md'),/SOUL\.md/)
  assert.match(read('AGENTS.md'),/memory\/journal\//)
  assert.match(read('SOUL.md'),/白桦/)
  assert.match(read('MEMORY.md'),/memory\/<topic>\.md/)
  assert.equal(read('memory/journal/2026-12.md'),'# Journal 2026-12\n')
  const manifest = JSON.parse(read('bot.json'))
  assert.equal(manifest.id,bot.id)
  assert.equal(manifest.name,bot.name)
  assert.equal(manifest.agent,'claude')
  assert.deepEqual(manifest.members,[])
  assert.match(manifest.avatar,/^mascot:(?:A1|B1|E1|F1|G1|H1)$/)
  assert.doesNotMatch(read('bot.json'),/private-account|private-token/)
  assert.equal(statSync(join(home,'bot.json')).mode & 0o777,0o600)
})

test('refresh preserves custom Markdown, notes and manifest extensions, but updates DB identity fields on rename', t => {
  const {home} = fixture(t)
  ensureBotHomeTemplate(home,partial(bot),december)
  writeFileSync(join(home,'SOUL.md'),'My original role')
  writeFileSync(join(home,'MEMORY.md'),'')
  writeFileSync(join(home,'CLAUDE.md'),'My own Claude instructions')
  writeFileSync(join(home,'memory','topic.md'),'Notes')
  const file = join(home,'bot.json')
  const saved = JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,JSON.stringify({...saved,custom:{language:'中文'}}))
  ensureBotHomeTemplate(home,partial({...bot,name:'雪松',provider:'codex'}),january)
  assert.deepEqual(JSON.parse(readFileSync(file).toString()),{...saved,name:'雪松',agent:'codex',custom:{language:'中文'}})
  assert.equal(readFileSync(join(home,'SOUL.md'),'utf8'),'My original role')
  assert.equal(readFileSync(join(home,'MEMORY.md'),'utf8'),'')
  assert.equal(readFileSync(join(home,'CLAUDE.md'),'utf8'),'My own Claude instructions')
  assert.equal(readFileSync(join(home,'memory','topic.md'),'utf8'),'Notes')
  assert.doesNotMatch(readFileSync(join(home,'AGENTS.md'),'utf8'),/白桦/)
  assert.deepEqual(readdirSync(join(home,'memory','journal')).sort(),['2026-12.md','2027-01.md'])
  const stamp = statSync(file).mtimeMs
  ensureBotHomeTemplate(home,partial({...bot,name:'雪松',provider:'codex'}),january)
  assert.equal(statSync(file).mtimeMs,stamp)
  assert.throws(() => ensureBotHomeTemplate(home,partial({...bot,id:'other'}),january),/身份|属于/)
})

test('only an explicit migration fills the two empty profile placeholders', t => {
  const {home} = fixture(t)
  mkdirSync(home)
  for (const name of ['SOUL.md','MEMORY.md','AGENTS.md']) writeFileSync(join(home,name),'')
  ensureBotHomeTemplate(home,partial(bot),december,{seedEmptyProfileFiles:true})
  assert.match(readFileSync(join(home,'SOUL.md'),'utf8'),/白桦/)
  assert.match(readFileSync(join(home,'MEMORY.md'),'utf8'),/# Memory/)
  assert.equal(readFileSync(join(home,'AGENTS.md'),'utf8'),'')
  writeFileSync(join(home,'MEMORY.md'),'')
  ensureBotHomeTemplate(home,partial(bot),december)
  assert.equal(readFileSync(join(home,'MEMORY.md'),'utf8'),'')
})

test('invalid or foreign bot identity is rejected before initializing a directory', t => {
  const {home} = fixture(t)
  mkdirSync(home)
  for (const value of [null, {id:'different'}]) {
    writeFileSync(join(home,'bot.json'),JSON.stringify(value))
    assert.throws(()=>ensureBotHomeTemplate(home,partial(bot),december),/身份/)
    assert.deepEqual(readdirSync(home),['bot.json'])
  }
})

test('activity is appended once to its local month without overwriting notes or recording secrets', t => {
  const {home} = fixture(t)
  ensureBotHomeTemplate(home,partial(bot),december)
  const dec = join(home,'memory','journal','2026-12.md')
  writeFileSync(dec,'manual entry')
  const event = {id:'item:7:done',kind:'事项 · 已完成',text:'确认交付\napi_key=privateSecret'}
  assert.equal(appendBotJournal(home,event,december),true)
  assert.equal(appendBotJournal(home,event,december),false)
  const journal = readFileSync(dec,'utf8')
  assert.match(journal,/^manual entry\n- 2026-12-31 \| 事项 · 已完成 \| 确认交付/)
  assert.doesNotMatch(journal,/privateSecret/)
  assert.equal(appendBotJournal(home,{...event,id:'item:9:done'},january),true)
  assert.match(readFileSync(join(home,'memory','journal','2027-01.md'),'utf8'),/^# Journal 2027-01\n- 2027-01-01/)
})

test('template and journal reject symlinks and multi-linked files', t => {
  const {root,home} = fixture(t)
  const external = join(root,'external')
  mkdirSync(external)
  symlinkSync(external,home)
  assert.throws(()=>ensureBotHomeTemplate(home,partial(bot),december))
  assert.deepEqual(readdirSync(external),[])
  rmSync(home)
  ensureBotHomeTemplate(home,partial(bot),december)
  const file = join(home,'bot.json')
  linkSync(file,join(external,'hardlink'))
  assert.throws(()=>ensureBotHomeTemplate(home,partial({...bot,name:'changed'}),december))
  assert.equal(JSON.parse(readFileSync(file).toString()).name,bot.name)
  rmSync(join(home,'memory','journal'),{recursive:true})
  symlinkSync(external,join(home,'memory','journal'))
  assert.throws(()=>appendBotJournal(home,{id:'1',kind:'事项',text:'报告'},january))
  assert.deepEqual(readdirSync(external),['hardlink'])
})
