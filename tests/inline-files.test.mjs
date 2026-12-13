import assert from 'node:assert/strict'
import test from 'node:test'
import { inlineFiles } from '../src/inlineFiles.ts'

test('short file references prefer exact paths and require an unambiguous component suffix', () => {
  const files = ['a/shared.md', 'b/shared.md', '/a/src/name.js', '/a/name.js', 'name.js', '/dir/long-name.js']
  const text = '`name.js:10` `./src/name.js` `shared.md` `./shared.md` `unknown.txt` `missing.txt:5`'
  const { references, pending } = inlineFiles(text, files)
  assert.deepEqual([...references], [['name.js', 'name.js'], ['./src/name.js', '/a/src/name.js']])
  assert.equal(pending, 'shared.md\n./shared.md\nmissing.txt')
})

test('only real local link targets disambiguate short code spans, even after repeated or encoded links', () => {
  const text = '`李 好.txt` [a](file:///docs/李%20好.txt) [b](/docs/李%20好.txt#L2) ![i](/b/李%20好.txt) ' +
    '[remote](https://example.test/test.pdf) `test.pdf` `README` `/tmp/other.pdf`'
  const { references, pending } = inlineFiles(text, new Set(['README', '/no-match/atest.pdf']))
  assert.deepEqual([...references], [['李 好.txt', '/docs/李 好.txt'], ['README', 'README']])
  assert.equal(pending, '')
})

test('workspace verification is bounded, deduplicated and omits absolute paths and non-file examples', () => {
  const files = Array.from({ length: 90 }, (_, i) => 'src/' + i + '.js')
  const text = ['../foo.js', '~/foo.js', '/tmp/foo.js', 'C:/foo.js', 'npm/yarn', ...files.flatMap(f => [f, f])]
    .map(value => '`' + value + '`').join(' ')
  assert.deepEqual(inlineFiles(text).pending.split('\n'), files.slice(0, 64))
})

test('ambiguous basenames never link to the first file in a large change set', () => {
  const files = Array.from({ length: 3000 }, (_, i) => '/project/' + i + '/index.ts')
  const text = ['`index.ts`', ...files.map(f => '`' + f.slice('/project/'.length) + '`')].join(' ')
  const { references, pending } = inlineFiles(text, files)
  assert.equal(references.size, files.length)
  assert.equal(references.get('0/index.ts'), files[0])
  assert.equal(references.get('2999/index.ts'), files.at(-1))
  assert.equal(pending, 'index.ts')
})
