/**
 * Pure text helpers for dsh-chat: HTML escaping, the markdown-lite renderer and
 * the answer-run merger. No DOM access, so `node --test` covers them and the
 * browser loads the same file.
 */

const hostOf = (url) => {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

/**
 * Only http(s) URLs may become navigable links or image sources. Citation and
 * search-hit URLs are model-controlled, so anything else (`javascript:`,
 * `data:`, a relative string, garbage) must degrade to inert text.
 */
export const isHttpUrl = (value) => {
  if (typeof value !== 'string' || value === '') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** Escape the five characters that can break out of text or an attribute. */
export const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

/**
 * Inline markdown over already-escaped text. Order matters: bold before
 * italic, and links before bare URLs so a labelled link keeps its label.
 */
export const renderInline = (text) => {
  let out = escapeHtml(text)
  out = out.replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`)
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer noopener">$2</a>')
  return out
}

/** Split a markdown table row into trimmed cells; `\|` stays inside a cell. */
const splitRow = (line) => {
  let value = line.trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|')) value = value.slice(0, -1)
  return value.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'))
}

/** `:---`, `:---:` and `---:` map to the cells' text alignment. */
const alignmentOf = (cell) => {
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return ''
}

/**
 * A GFM table. Wide tables scroll inside their own box instead of dragging the
 * whole column, and the wrapper keeps the rounded border off the text.
 */
const renderTable = (head, aligns, rows) => {
  const cell = (tag, value, index) => {
    const style = aligns[index] ? ` style="text-align:${aligns[index]}"` : ''
    return `<${tag}${style}>${renderInline(value)}</${tag}>`
  }
  const thead = `<thead><tr>${head.map((value, index) => cell('th', value, index)).join('')}</tr></thead>`
  const tbody = rows.length
    ? `<tbody>${rows.map((row) => `<tr>${splitRow(row).map((value, index) => cell('td', value, index)).join('')}</tr>`).join('')}</tbody>`
    : ''
  return `<div class="table-wrap"><table>${thead}${tbody}</table></div>`
}

/** The `| --- | :--: |` row that turns the line above it into a table header. */
const isTableDelimiter = (line) => typeof line === 'string' && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)

/**
 * Line-oriented markdown-lite: headings, lists, quotes, rules, fenced code and
 * paragraphs. Every text fragment is escaped before any tag is produced, so raw
 * HTML in an answer can never render as markup.
 */
export const renderMarkdown = (text) => {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  const html = []
  let inCode = false
  let codeLang = ''
  let codeLines = []
  let listType = null

  const closeList = () => {
    if (listType) {
      html.push(`</${listType}>`)
      listType = null
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fence = /^```(\w*)\s*$/.exec(line)
    if (inCode) {
      if (fence) {
        html.push(
          `<pre data-lang="${escapeHtml(codeLang)}"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`
        )
        inCode = false
        codeLines = []
        codeLang = ''
      } else {
        codeLines.push(line)
      }
      continue
    }
    if (fence) {
      closeList()
      inCode = true
      codeLang = fence[1]
      continue
    }
    if (line.trim() === '') {
      closeList()
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      html.push(`<h${heading[1].length}>${renderInline(heading[2])}</h${heading[1].length}>`)
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      closeList()
      html.push('<hr />')
      continue
    }
    if (/^>\s?/.test(line)) {
      closeList()
      html.push(`<blockquote>${renderInline(line.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }
    if (line.includes('|') && isTableDelimiter(lines[i + 1])) {
      closeList()
      const head = splitRow(line)
      const aligns = splitRow(lines[i + 1]).map(alignmentOf)
      const rows = []
      let cursor = i + 2
      while (cursor < lines.length && lines[cursor].trim() !== '' && lines[cursor].includes('|')) {
        rows.push(lines[cursor])
        cursor += 1
      }
      html.push(renderTable(head, aligns, rows))
      i = cursor - 1
      continue
    }
    const ordered = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (ordered) {
      if (listType !== 'ol') {
        closeList()
        html.push('<ol>')
        listType = 'ol'
      }
      html.push(`<li>${renderInline(ordered[1])}</li>`)
      continue
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line)
    if (bullet) {
      if (listType !== 'ul') {
        closeList()
        html.push('<ul>')
        listType = 'ul'
      }
      html.push(`<li>${renderInline(bullet[1])}</li>`)
      continue
    }
    closeList()
    html.push(`<p>${renderInline(line)}</p>`)
  }
  if (inCode) html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
  closeList()
  return html.join('')
}

/**
 * Merge consecutive text blocks into markdown runs. The stream splits assistant
 * text whenever a citation arrives, so one paragraph often spans several blocks
 * and the tail may start with "。"; joining them keeps citations inline and stops
 * stray punctuation from becoming its own paragraph. Any non-text block ends the
 * current run.
 * @param blocks - durable assistant blocks in stream order.
 * @param numberOf - citation URL to its conversation-wide source number.
 * @returns runs as `{ start, markdown }`, where `start` is the first block index.
 */
export const mergeAnswerRuns = (blocks, numberOf) => {
  const runs = []
  let current = ''
  let start = -1
  let markerAt = -1
  let markerLen = 0
  const flush = () => {
    if (current.trim() !== '') runs.push({ start, markdown: current })
    current = ''
    start = -1
    markerAt = -1
    markerLen = 0
  }
  const appendMarkers = (markers) => {
    if (markers === '') return
    const tail = /(\s*)$/.exec(current)[1]
    markerAt = current.length - tail.length
    markerLen = markers.length
    current = current.slice(0, markerAt) + markers + tail
  }
  ;(blocks ?? []).forEach((block, index) => {
    if (block.type !== 'text') {
      flush()
      return
    }
    if (start === -1) start = index
    let piece = block.text ?? ''
    if (markerLen > 0) {
      const lead = /^[。，、；：！？）】」』…]+/.exec(piece)
      if (lead) {
        const head = current.slice(0, markerAt)
        const markers = current.slice(markerAt, markerAt + markerLen)
        const rest = current.slice(markerAt + markerLen)
        current = head + lead[0] + markers + rest
        markerAt += lead[0].length
        piece = piece.slice(lead[0].length)
      }
      markerLen = 0
    }
    current += piece
    let markers = ''
    for (const citation of block.citations ?? []) {
      const number = numberOf(citation.url)
      if (number !== undefined) markers += '«cite:' + number + '»'
    }
    appendMarkers(markers)
  })
  flush()
  return runs
}

/** The answer text without citations, used for copy, speech and share. */
export const plainText = (message) =>
  (message.blocks ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')

/** Sources one assistant block contributes: search hits, a fetched page, cited pages. */
export const blockSources = (block) => {
  if (block?.type === 'searchResult') {
    return (block.items ?? []).map((item) => ({
      url: item.url,
      title: item.title ?? item.url,
      snippet: item.snippet ?? '',
      siteName: item.site_name ?? hostOf(item.url),
      siteIcon: item.site_icon ?? null,
      pageAge: item.page_age ?? null,
    }))
  }
  if (block?.type === 'fetchResult') {
    if (block.error || !block.url) return []
    return [{ url: block.url, title: block.title ?? block.url, snippet: '', siteName: hostOf(block.url), siteIcon: null, pageAge: null }]
  }
  if (block?.type === 'text') {
    return (block.citations ?? []).map((citation) => ({
      url: citation.url,
      title: citation.title ?? citation.url,
      snippet: citation.cited_text ?? '',
      siteName: hostOf(citation.url),
      siteIcon: null,
      pageAge: null,
    }))
  }
  return []
}

/** Number a flat source list from 1, dropping empty and duplicate URLs. */
export const numberSources = (items) => {
  const list = []
  const seen = new Map()
  for (const item of items) {
    if (!item.url || seen.has(item.url)) continue
    seen.set(item.url, list.length + 1)
    list.push({ ...item, index: list.length + 1 })
  }
  return { list, index: seen }
}

/**
 * Sources one answer used, numbered from 1 inside that answer only: two
 * questions in the same conversation keep separate result sets, so a citation
 * number means the same thing in the text and in the side panel.
 */
export const collectSources = (message) => {
  // Citation numbers follow the answer text so a reader meets them in order; pages
  // that were searched but never cited come after the cited ones.
  const blocks = message?.blocks ?? []
  const cited = blocks.filter((block) => block.type === 'text')
  const rest = blocks.filter((block) => block.type !== 'text')
  return numberSources([...cited, ...rest].flatMap(blockSources))
}

/** Query text behind a search-result block, used as the panel subtitle. */
export const searchQueryOf = (blocks, blockIndex) => {
  const block = blocks?.[blockIndex]
  if (!block) return ''
  for (let index = blockIndex; index >= 0; index -= 1) {
    const candidate = blocks[index]
    if (candidate.type !== 'search') continue
    if (candidate.id && block.toolUseId && candidate.id !== block.toolUseId) continue
    const input = candidate.input ?? {}
    const query = input.query ?? input.q ?? (Array.isArray(input.queries) ? input.queries[0] : '')
    return typeof query === 'string' ? query : ''
  }
  return ''
}
