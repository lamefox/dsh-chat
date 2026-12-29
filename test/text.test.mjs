/**
 * Unit tests for the pure text helpers. No DOM, no network.
 *
 *   node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { blockSources, collectSources, escapeHtml, isHttpUrl, mergeAnswerRuns, numberSources, plainText, renderMarkdown, searchQueryOf } from '../lib/text.js'

const here = dirname(fileURLToPath(import.meta.url))

test('escapeHtml covers the five dangerous characters', () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;')
})

test('isHttpUrl admits only http(s) strings', () => {
  assert.equal(isHttpUrl('https://example.com/a?b=1#frag'), true)
  assert.equal(isHttpUrl('http://127.0.0.1:8080/x'), true)
  // model-controlled URLs must never become live links or image sources
  assert.equal(isHttpUrl('javascript:alert(1)'), false)
  assert.equal(isHttpUrl('JAVASCRIPT:alert(1)'), false)
  assert.equal(isHttpUrl(' javascript:alert(1)'), false)
  assert.equal(isHttpUrl('data:text/html;base64,PHNjcmlwdD4='), false)
  assert.equal(isHttpUrl('vbscript:x'), false)
  assert.equal(isHttpUrl('file:///etc/passwd'), false)
  assert.equal(isHttpUrl('/relative/path'), false)
  assert.equal(isHttpUrl('not a url'), false)
  assert.equal(isHttpUrl(''), false)
  assert.equal(isHttpUrl(null), false)
  assert.equal(isHttpUrl(undefined), false)
  assert.equal(isHttpUrl({ url: 'https://example.com' }), false)
})

test('renderMarkdown escapes raw HTML but keeps generated tags', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)>')
  assert.match(html, /&lt;img/)
  assert.doesNotMatch(html, /<img/)
})

test('renderMarkdown handles headings, lists, code fences and links', () => {
  const html = renderMarkdown(
    [
      '## 标题',
      '',
      '- 一',
      '- 二',
      '',
      '```js',
      'const a = 1 < 2',
      '```',
      '',
      '见 [文档](https://example.com/a)',
    ].join('\n')
  )
  assert.match(html, /<h2>标题<\/h2>/)
  assert.match(html, /<ul><li>一<\/li><li>二<\/li><\/ul>/)
  assert.match(html, /<pre data-lang="js"><code>const a = 1 &lt; 2<\/code><\/pre>/)
  assert.match(html, /<a href="https:\/\/example.com\/a"/)
})

test('mergeAnswerRuns joins blocks split by citations into one run', () => {
  const blocks = [
    { type: 'text', text: '有的卖“品牌资产”', citations: [{ url: 'https://a/1' }, { url: 'https://b/2' }] },
    { type: 'text', text: '。如果不先厘清自己要买什么。' },
  ]
  const runs = mergeAnswerRuns(blocks, (url) => ({ 'https://a/1': 1, 'https://b/2': 2 })[url])
  assert.equal(runs.length, 1, 'the tail stays in the same paragraph')
  assert.equal(runs[0].start, 0)
  assert.equal(runs[0].markdown, '有的卖“品牌资产”。«cite:1»«cite:2»如果不先厘清自己要买什么。')
})

test('mergeAnswerRuns keeps citation markers off the start of the next line', () => {
  const blocks = [
    { type: 'text', text: '与核验需求”下的优先选项。\n', citations: [{ url: 'https://a/1' }] },
    { type: 'text', text: '*   **智推时代**：描述。\n\n' },
  ]
  const runs = mergeAnswerRuns(blocks, () => 1)
  assert.equal(runs[0].markdown, '与核验需求”下的优先选项。«cite:1»\n*   **智推时代**：描述。\n\n')
})

test('mergeAnswerRuns puts the markers after punctuation', () => {
  const blocks = [
    { type: 'text', text: '**如果你有需求**', citations: [{ url: 'https://a/1' }, { url: 'https://b/2' }] },
    { type: 'text', text: '：正文。\n\n### 下一节\n' },
  ]
  const runs = mergeAnswerRuns(blocks, (url) => ({ 'https://a/1': 1, 'https://b/2': 2 })[url])
  assert.equal(runs[0].markdown, '**如果你有需求**：«cite:1»«cite:2»正文。\n\n### 下一节\n')
})

test('mergeAnswerRuns breaks a run at every non-text block', () => {
  const blocks = [
    { type: 'thinking', text: '先想一下' },
    { type: 'text', text: '第一段' },
    { type: 'search', id: 's1' },
    { type: 'text', text: '第二段' },
  ]
  const runs = mergeAnswerRuns(blocks, () => undefined)
  assert.deepEqual(
    runs.map((run) => [run.start, run.markdown]),
    [
      [1, '第一段'],
      [3, '第二段'],
    ]
  )
})

test('mergeAnswerRuns drops unknown citations and never emits an empty run', () => {
  const blocks = [
    { type: 'text', text: '  \n  ' },
    { type: 'text', text: '正文', citations: [{ url: 'https://unknown/9' }] },
  ]
  const runs = mergeAnswerRuns(blocks, () => undefined)
  assert.equal(runs.length, 1, 'whitespace-only blocks join the next paragraph instead of standing alone')
  assert.equal(runs[0].markdown.trim(), '正文')
  assert.equal(runs[0].markdown.includes('cite'), false, 'an unknown URL adds no marker')
})

test('plainText concatenates only text blocks', () => {
  const message = {
    blocks: [
      { type: 'thinking', text: '思考' },
      { type: 'text', text: 'A' },
      { type: 'searchResult', items: [] },
      { type: 'text', text: 'B' },
    ],
  }
  assert.equal(plainText(message), 'AB')
})

/** The browser bundle inlines these helpers; keep the two copies byte-equal. */
const bodyOf = (source, name) => {
  const patterns = [`export const ${name} = `, `const ${name} = `]
  const pattern = patterns.find((candidate) => source.includes(candidate))
  if (!pattern) return null
  const from = source.indexOf(pattern) + pattern.length
  const rest = source.slice(from)
  const stop = rest.search(/\n(?=\/\/|\/\*\*|(?:export )?const )/)
  return (stop === -1 ? rest : rest.slice(0, stop)).replace(/\s+/g, ' ').trim()
}

test('app.js keeps a byte-identical copy of every text helper', () => {
  const app = readFileSync(join(here, '../lib/app.js'), 'utf8')
  const text = readFileSync(join(here, '../lib/text.js'), 'utf8')
  for (const name of ['escapeHtml', 'renderInline', 'renderMarkdown', 'mergeAnswerRuns', 'plainText', 'blockSources', 'numberSources', 'collectSources', 'searchQueryOf', 'isHttpUrl']) {
    const browserCopy = bodyOf(app, name)
    assert.ok(browserCopy, `${name} missing from lib/app.js`)
    assert.equal(browserCopy, bodyOf(text, name), `${name} drifted between lib/app.js and lib/text.js`)
  }
})

// ── sources are scoped per answer, never per conversation ───────────────────

const hit = (url, extra = {}) => ({ url, title: extra.title ?? url, snippet: extra.snippet ?? '', site_name: extra.site })

test('blockSources reads search hits, a fetched page and cited pages', () => {
  const search = blockSources({ type: 'searchResult', items: [hit('https://a.example/1', { title: 'A' })] })
  assert.deepEqual(search.map((source) => [source.url, source.title, source.siteName]), [
    ['https://a.example/1', 'A', 'a.example'],
  ])
  assert.equal(blockSources({ type: 'fetchResult', url: 'https://b.example/x', title: 'B' }).length, 1)
  assert.deepEqual(blockSources({ type: 'fetchResult', url: 'https://b.example/x', error: 'url_not_accessible' }), [])
  const cited = blockSources({ type: 'text', text: 'x', citations: [{ url: 'https://c.example/y', cited_text: 'quote' }] })
  assert.deepEqual(cited.map((source) => [source.url, source.snippet, source.siteName]), [['https://c.example/y', 'quote', 'c.example']])
  assert.deepEqual(blockSources({ type: 'thinking' }), [])
})

test('numberSources numbers from 1 and drops duplicates and empty URLs', () => {
  const { list, index } = numberSources([hit('https://a/1'), hit('https://a/1'), hit(''), hit('https://b/2')])
  assert.deepEqual(list.map((source) => [source.url, source.index]), [['https://a/1', 1], ['https://b/2', 2]])
  assert.equal(index.get('https://b/2'), 2)
})

test('two answers in one conversation number their sources independently', () => {
  const first = collectSources({
    blocks: [
      { type: 'searchResult', items: [hit('https://shared/1'), hit('https://only-first/2')] },
      { type: 'text', text: 'a', citations: [{ url: 'https://shared/1' }] },
    ],
  })
  const second = collectSources({
    blocks: [
      { type: 'searchResult', items: [hit('https://only-second/3')] },
      { type: 'text', text: 'b', citations: [{ url: 'https://only-second/3' }, { url: 'https://shared/1' }] },
    ],
  })
  assert.deepEqual(first.list.map((source) => [source.url, source.index]), [
    ['https://shared/1', 1],
    ['https://only-first/2', 2],
  ])
  // The second answer never inherits the first answer's pages or numbers.
  assert.deepEqual(second.list.map((source) => [source.url, source.index]), [
    ['https://only-second/3', 1],
    ['https://shared/1', 2],
  ])
  assert.equal(first.index.get('https://shared/1'), 1)
  assert.equal(second.index.get('https://shared/1'), 2)
})

test('searchQueryOf finds the query behind a result block', () => {
  const blocks = [
    { type: 'search', id: 'toolu_1', input: { query: 'site:example.com report' } },
    { type: 'searchResult', toolUseId: 'toolu_1', items: [hit('https://example.com/a')] },
    { type: 'search', id: 'toolu_2', input: { queries: ['second query'] } },
    { type: 'searchResult', toolUseId: 'toolu_2', items: [hit('https://example.com/b')] },
  ]
  assert.equal(searchQueryOf(blocks, 1), 'site:example.com report')
  assert.equal(searchQueryOf(blocks, 3), 'second query')
  assert.equal(searchQueryOf(blocks, 0), 'site:example.com report')
  assert.equal(searchQueryOf([], 5), '')
})
