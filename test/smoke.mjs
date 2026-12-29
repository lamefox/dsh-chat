/**
 * End-to-end smoke test without the DSH boot: mounts the plugin's routes on a
 * plain http server and points the proxy at a fake upstream.
 *
 *   node test/smoke.mjs
 */
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const storeHome = mkdtempSync(join(tmpdir(), 'dsh-chat-smoke-'))
process.env.DSH_HOME = storeHome
import strictAssert from 'node:assert/strict'

// Count what actually ran, so the closing line never drifts from the suite.
let checks = 0
const assert = {}
for (const key of Object.keys(strictAssert)) {
  const value = strictAssert[key]
  assert[key] = typeof value === 'function' ? (...args) => {
    checks += 1
    return value(...args)
  } : value
}
import { apply } from '../lib/index.js'

const sse = (frames) =>
  frames
    .map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('')

const upstreamFrames = [
  {
    event: 'message_start',
    data: { type: 'message_start', message: { id: 'm1', model: 'deepseek-flash', usage: { input_tokens: 12, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
  },
  { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } } },
  { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先搜索一下。' } } },
  { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
  {
    event: 'content_block_start',
    data: {
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'server_tool_use',
        id: 'srvtoolu_s_1_abc',
        name: 'deepseek_web_search',
        input: { action: 'search', queries: ['DeepSeek V4.1'] },
        caller: { type: 'direct' },
        kind: 'search',
      },
    },
  },
  { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
  {
    event: 'content_block_start',
    data: {
      type: 'content_block_start',
      index: 2,
      content_block: {
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_s_1_abc',
        kind: 'search',
        content: [
          { type: 'web_search_result', title: '更新说明', url: 'https://api-docs.deepseek.com/news/news261017/', snippet: '新版本要点', site_name: 'DeepSeek', site_icon: null, page_age: null, encrypted_content: 'x' },
        ],
      },
    },
  },
  { event: 'content_block_stop', data: { type: 'content_block_stop', index: 2 } },
  { event: 'content_block_start', data: { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } } },
  { event: 'content_block_delta', data: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'V4.1 ' } } },
  { event: 'content_block_delta', data: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '新增了工具能力。' } } },
  { event: 'content_block_delta', data: { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://api-docs.deepseek.com/news/news261017/', title: '更新说明', encrypted_index: '', cited_text: 'V4.1 新增了工具能力。' } } } },
  { event: 'content_block_stop', data: { type: 'content_block_stop', index: 3 } },
  { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, title: 'DeepSeek V4.1 更新' }, usage: { input_tokens: 9078, output_tokens: 42, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
  { event: 'message_stop', data: { type: 'message_stop' } },
]

let received = null
const upstream = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  received = { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(sse(upstreamFrames))
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/anthropic/v1`

const routes = []
const ctx = {
  webServer: {
    register(route) {
      routes.push(route)
      return () => {}
    },
    getOrigin() {
      return `http://127.0.0.1:${server.address().port}`
    },
  },
  logger: () => ({ info() {}, warn() {} }),
  effect: (factory) => factory(),
}

apply(ctx, { apiKey: 'test-key', baseUrl: upstreamUrl, openBrowser: 'never' })

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const exact = routes.find((route) => route.kind === 'exact' && route.path === url.pathname)
  // Mirror the host contract: a prefix matches itself or `p/<anything>`, and a
  // registered path never carries a trailing slash (a trailing slash never matches).
  const prefix = routes.find(
    (route) =>
      route.kind === 'prefix' &&
      (url.pathname === route.path || url.pathname.startsWith(`${route.path}/`))
  )
  const route = exact ?? prefix
  if (!route) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  await route.handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

// 0. DSH 0.3.0+ gates every web route by default: the share page, its snapshot
// and the static assets must declare `auth: 'anonymous'`, the owner page must
// not (the page token is what protects the write endpoints).
const routeOf = (path) => routes.find((route) => route.path === path)
assert.equal(routeOf('/chat/share')?.auth, 'anonymous', 'share page is public')
assert.equal(routeOf('/chat/api/share')?.auth, 'anonymous', 'share snapshot is public')
assert.equal(routeOf('/chat/app.js')?.auth, 'anonymous', 'app.js is public')
assert.equal(routeOf('/chat/style.css')?.auth, 'anonymous', 'style.css is public')
assert.notEqual(routeOf('/chat')?.auth, 'anonymous', 'owner page keeps the default')
assert.notEqual(routeOf('/chat/api/sessions')?.auth, 'anonymous', 'the API keeps the default')

// 0. route contract: no trailing slashes, unique (kind, path)
const seen = new Set()
for (const route of routes) {
  assert.equal(route.path.endsWith('/'), false, `prefix/exact path must not end with "/": ${route.path}`)
  const key = `${route.kind} ${route.path}`
  assert.equal(seen.has(key), false, `duplicate route ${key}`)
  seen.add(key)
}

// 1. the page boots with an injected token and no template placeholders left
const page = await (await fetch(`${origin}/chat`)).text()
assert.match(page, /dsh-chat/, 'page renders the app shell')
assert.match(page, /name="dsh-chat-token" content="[^"]{10,}"/, 'page carries a page token')
assert.doesNotMatch(page, /__DSH_CHAT_TOKEN__/, 'token placeholder replaced')
assert.doesNotMatch(page, /__DSH_CHAT_STATE__/, 'state placeholder replaced')
const token = /name="dsh-chat-token" content="([^"]+)"/.exec(page)[1]

// 2. assets are served
for (const [file, type] of [['app.js', 'javascript'], ['style.css', 'text/css']]) {
  const response = await fetch(`${origin}/chat/${file}`)
  assert.equal(response.status, 200, `${file} served`)
  assert.match(response.headers.get('content-type') ?? '', new RegExp(type), `${file} content type`)
}

// 2.5 pages and assets ship CSP: the inline boot script is nonce-scoped, the
// page may only be framed by its own origin, and referrers never leave.
const guarded = await fetch(`${origin}/chat`)
const pageCsp = guarded.headers.get('content-security-policy') ?? ''
assert.match(pageCsp, /default-src 'self'/, 'page CSP locks the default source')
assert.match(pageCsp, /script-src 'self' 'nonce-[^']+'/)
assert.match(pageCsp, /frame-ancestors 'self'/, 'no cross-origin framing')
assert.equal(guarded.headers.get('x-content-type-options'), 'nosniff')
assert.match(guarded.headers.get('referrer-policy') ?? '', /no-referrer/)
const pageHtml = await guarded.text()
const nonce = /<script nonce="([^"]+)"/.exec(pageHtml)?.[1]
assert.ok(nonce, 'the inline boot script carries the response nonce')
assert.equal(pageCsp.includes(`'nonce-${nonce}'`), true, 'the CSP nonce matches the boot script')
for (const file of ['app.js', 'style.css']) {
  const asset = await fetch(`${origin}/chat/${file}`)
  assert.match(asset.headers.get('content-security-policy') ?? '', /default-src 'self'/, `${file} ships CSP`)
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff')
}

// 3. the proxy refuses a request without the page token
const denied = await fetch(`${origin}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ messages: [] }),
})
assert.equal(denied.status, 401, 'missing token rejected')

// 4. the proxy injects chat-demo fields and streams SSE verbatim
const streamed = await fetch(`${origin}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-chat-token': token },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'DeepSeek V4.1 有哪些更新？' }], model: 'from-client' }),
})
assert.equal(streamed.status, 200)
assert.match(streamed.headers.get('content-type') ?? '', /text\/event-stream/)
const text = await streamed.text()
assert.match(text, /event: message_stop/, 'SSE reaches the client untouched')
assert.match(text, /web_search_tool_result/, 'search result block forwarded')
assert.match(text, /citations_delta/, 'citation delta forwarded')

assert.equal(received.url, '/anthropic/v1/messages')
assert.equal(received.headers['x-api-key'], 'test-key', 'key injected server side')
assert.equal(received.body.stream, true, 'stream forced on')
assert.equal(received.body.model, 'from-client', 'client model wins over the default')
assert.deepEqual(received.body.tools, [
  { type: 'deepseek_web_search', name: 'deepseek_web_search' },
  { type: 'deepseek_read_url', name: 'deepseek_read_url' },
])
assert.deepEqual(received.body.safety_check, { level: 'high' })
assert.deepEqual(received.body.title, { enabled: true })

// 4b. a client may narrow the tool set, never widen it
const narrow = await fetch(`${origin}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-chat-token': token },
  body: JSON.stringify({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'deepseek_web_search' }, { name: 'some_client_tool' }],
  }),
})
assert.equal(narrow.status, 200)
await narrow.text()
assert.deepEqual(received.body.tools, [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }], 'subset honoured, unknown tool dropped')

const none = await fetch(`${origin}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-chat-token': token },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
})
assert.equal(none.status, 200)
await none.text()
assert.equal('tools' in received.body, false, 'empty pill state sends no tools at all')
assert.deepEqual(received.body.safety_check, { level: 'high' }, 'safety check is not affected by the pills')

// 4c. a client that disconnects mid-stream must release the upstream: the
// proxy loop exits, `finally` runs and the upstream socket closes. Regression
// for writeChunk parking forever when `close` fired before its listeners were
// attached (the loop then leaked one pending promise + upstream body per
// disconnect, even though the server kept answering).
{
  const upstreamClosed = { value: false }
  const slow = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.on('close', () => {
      upstreamClosed.value = true
    })
    let i = 0
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer)
      res.write(
        sse([{ event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `t${i++}` } } }])
      )
    }, 20)
  })
  await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve))
  const disconnectRoutes = []
  const disconnectServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const route =
      disconnectRoutes.find((entry) => entry.kind === 'exact' && entry.path === url.pathname) ??
      disconnectRoutes.find((entry) => entry.kind === 'prefix' && (url.pathname === entry.path || url.pathname.startsWith(`${entry.path}/`)))
    await route.handler(req, res)
  })
  apply(
    {
      logger: ctx.logger,
      effect: ctx.effect,
      webServer: { register: (route) => (disconnectRoutes.push(route), () => {}) },
    },
    { apiKey: 'test-key', baseUrl: `http://127.0.0.1:${slow.address().port}/anthropic/v1`, openBrowser: 'never' }
  )
  await new Promise((resolve) => disconnectServer.listen(0, '127.0.0.1', resolve))
  const disconnectOrigin = `http://127.0.0.1:${disconnectServer.address().port}`
  const disconnectPageToken = /name="dsh-chat-token" content="([^"]+)"/.exec(
    await (await fetch(`${disconnectOrigin}/chat`)).text()
  )[1]

  await new Promise((resolve) => {
    const request = http.request(`${disconnectOrigin}/chat/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-chat-token': disconnectPageToken },
    }, (response) => {
      let seen = 0
      response.on('data', () => {
        if (++seen === 2) {
          request.destroy()
          resolve()
        }
      })
      response.on('error', () => resolve())
    })
    request.on('error', () => resolve())
    request.end(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }))
  })
  const deadline = Date.now() + 2000
  while (!upstreamClosed.value && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(upstreamClosed.value, true, 'a disconnected SSE client releases the upstream connection')
  const afterDisconnect = await fetch(`${disconnectOrigin}/chat/style.css`)
  assert.equal(afterDisconnect.status, 200, 'the server keeps answering after a mid-stream disconnect')
  disconnectServer.close()
  slow.close()
}

// 5. state reports the key without leaking it
const state = await (await fetch(`${origin}/chat/api/state`, { headers: { 'x-dsh-chat-token': token } })).json()
assert.equal(state.hasKey, true)
assert.equal(state.keyRef, 'entry config')
assert.equal(JSON.stringify(state).includes('test-key'), false, 'state never leaks the key')

// 6. an upstream failure keeps its status and message
received = null
const failing = http.createServer(async (req, res) => {
  res.writeHead(429, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit' } }))
})
await new Promise((resolve) => failing.listen(0, '127.0.0.1', resolve))
const failingRoutes = []
apply(
  { ...ctx, webServer: { ...ctx.webServer, register: (route) => (failingRoutes.push(route), () => {}) } },
  {
    apiKey: 'k',
    baseUrl: `http://127.0.0.1:${failing.address().port}/anthropic/v1`,
    openBrowser: 'never',
    // regression: a `$&`-shaped value used to be re-interpreted as a replace
    // pattern and could re-open template placeholders in the page HTML
    model: 'deepseek-$&chat',
  }
)
const failingServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const route = failingRoutes.find((entry) => entry.path === url.pathname)
  await route.handler(req, res)
})
await new Promise((resolve) => failingServer.listen(0, '127.0.0.1', resolve))
const failingPage = await (await fetch(`http://127.0.0.1:${failingServer.address().port}/chat`)).text()
const failingToken = /name="dsh-chat-token" content="([^"]+)"/.exec(failingPage)[1]
assert.doesNotMatch(failingPage, /__DSH_CHAT_(TOKEN|STATE|PATH|NONCE)__/, 'a $& config value cannot re-open placeholders')
assert.match(failingPage, /"model":"deepseek-\$&chat"/, 'the value reaches the page literally')
const limited = await fetch(`http://127.0.0.1:${failingServer.address().port}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-chat-token': failingToken },
  body: JSON.stringify({ messages: [] }),
})
assert.equal(limited.status, 429, 'upstream status preserved')
assert.match(await limited.text(), /rate limited/, 'upstream error body preserved')

// 7. durable store: sessions, messages, search, delete
const json = (res) => res.json()
const auth = { 'x-dsh-chat-token': token, 'content-type': 'application/json' }

const created = await json(
  await fetch(`${origin}/chat/api/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ id: 'smoke-s1', title: '冒烟会话' }),
  })
)
assert.equal(created.session.id, 'smoke-s1')

const first = await json(
  await fetch(`${origin}/chat/api/sessions/smoke-s1/messages`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ message: { id: 'sm1', role: 'user', text: '南京 GEO 服务商有哪些', at: 1 } }),
  })
)
assert.equal(first.seq, 1)

const second = await json(
  await fetch(`${origin}/chat/api/sessions/smoke-s1/messages`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      message: { id: 'sm2', role: 'assistant', status: 'done', blocks: [{ type: 'text', text: '服务商盘点推荐' }], at: 2 },
    }),
  })
)
assert.equal(second.seq, 2)

const loaded = await json(await fetch(`${origin}/chat/api/sessions/smoke-s1`, { headers: auth }))
assert.equal(loaded.messages.length, 2, 'both messages load in order')

const list = await json(await fetch(`${origin}/chat/api/sessions`, { headers: auth }))
assert.equal(list.sessions[0].messageCount, 2)

const hits = await json(await fetch(`${origin}/chat/api/search?q=${encodeURIComponent('服务商')}`, { headers: auth }))
assert.ok(hits.hits.length >= 1, 'full-text search finds the answer')

const imported = await json(
  await fetch(`${origin}/chat/api/import`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sessions: [{ id: 'legacy', title: '旧会话', createdAt: 1, messages: [{ role: 'user', text: '旧问题' }] }] }),
  })
)
assert.equal(imported.imported, 1, 'browser data can be imported')

const rewound = await json(
  await fetch(`${origin}/chat/api/sessions/smoke-s1/messages/delete`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ ids: ['sm2'] }),
  })
)
assert.equal(rewound.removed, 1, 'regenerate can rewind a single answer')
assert.equal((await json(await fetch(`${origin}/chat/api/sessions/smoke-s1`, { headers: auth }))).messages.length, 1)

const removed = await json(
  await fetch(`${origin}/chat/api/sessions/smoke-s1`, { method: 'DELETE', headers: auth })
)
assert.equal(removed.ok, true)
assert.equal((await fetch(`${origin}/chat/api/sessions/smoke-s1`, { headers: auth })).status, 404, 'deleted session is gone')

// 8. workspaces group conversations without owning them
const workspace = await json(
  await fetch(`${origin}/chat/api/workspaces`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ id: 'ws-1', name: '工作区 A' }),
  })
)
assert.equal(workspace.workspace.name, '工作区 A')

const moved = await json(
  await fetch(`${origin}/chat/api/sessions/legacy`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ workspaceId: 'ws-1' }),
  })
)
assert.equal(moved.ok, true)

const grouped = await json(await fetch(`${origin}/chat/api/sessions?workspaceId=ws-1`, { headers: auth }))
assert.deepEqual(grouped.sessions.map((session) => session.id), ['legacy'], 'the filter returns only grouped sessions')
const ungrouped = await json(await fetch(`${origin}/chat/api/sessions?workspaceId=none`, { headers: auth }))
assert.equal(ungrouped.sessions.length, 0)

const renamed = await json(
  await fetch(`${origin}/chat/api/workspaces/ws-1`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ name: '改名后的工作区' }),
  })
)
assert.equal(renamed.ok, true)
assert.equal((await json(await fetch(`${origin}/chat/api/workspaces`, { headers: auth }))).workspaces[0].name, '改名后的工作区')

const clearedWorkspace = await json(
  await fetch(`${origin}/chat/api/workspaces/ws-1`, { method: 'DELETE', headers: auth })
)
assert.equal(clearedWorkspace.ok, true)
const afterWorkspaceDelete = await json(await fetch(`${origin}/chat/api/sessions/legacy`, { headers: auth }))
assert.equal(afterWorkspaceDelete.session.workspaceId, null, 'a deleted workspace returns its sessions to ungrouped')
assert.equal((await json(await fetch(`${origin}/chat/api/sessions/legacy`, { headers: auth }))).messages.length, 1)

const cleared = await json(await fetch(`${origin}/chat/api/sessions`, { method: 'DELETE', headers: auth }))
assert.equal(cleared.removed, 1, 'clear-all removes every conversation')
assert.equal((await json(await fetch(`${origin}/chat/api/sessions`, { headers: auth }))).sessions.length, 0)

// 8.5 share links: a frozen, token-free snapshot behind a random id
const shareSession = await json(
  await fetch(`${origin}/chat/api/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ id: 'share-src', title: '要分享的对话' }),
  })
)
assert.equal(shareSession.session.id, 'share-src')
for (const [index, message] of [
  { id: 'share-u1', role: 'user', status: 'done', text: '第一问：先进封装', at: 1 },
  {
    id: 'share-a1',
    role: 'assistant',
    status: 'done',
    stopReason: 'end_turn',
    at: 2,
    blocks: [{ type: 'text', text: '第一答：先进封装在系统级集成。' }],
  },
].entries()) {
  const response = await fetch(`${origin}/chat/api/sessions/share-src/messages`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ seq: index + 1, message }),
  })
  assert.equal(response.status, 200)
}

const beforeShare = await json(await fetch(`${origin}/chat/api/sessions/share-src/share`, { headers: auth }))
assert.equal(beforeShare.share, null, 'nothing is shared until asked')

const shared = await json(
  await fetch(`${origin}/chat/api/sessions/share-src/share`, { method: 'POST', headers: auth })
)
assert.match(shared.share.id, /^[A-Za-z0-9_-]{12,}$/, 'share ids are random, not guessable')
assert.equal(shared.share.url, `${origin}/chat/share/${shared.share.id}`)
const shareId = shared.share.id

// the public page and its snapshot need no token at all
const publicResponse = await fetch(`${origin}/chat/share/${shareId}`)
const publicPage = await publicResponse.text()
assert.equal(publicResponse.status, 200)
assert.match(publicPage, /"readOnly":true/, 'the page boots in read-only mode')
assert.match(publicPage, /name="dsh-chat-token" content=""/, 'the public page carries no page token')
assert.doesNotMatch(publicPage, /__DSH_CHAT_STATE__/, 'state placeholder replaced')
assert.match(publicResponse.headers.get('content-security-policy') ?? '', /script-src 'self' 'nonce-/, 'the public page ships CSP too')
assert.match(publicResponse.headers.get('referrer-policy') ?? '', /no-referrer/)
assert.equal(publicResponse.headers.get('x-content-type-options'), 'nosniff', 'the public page also refuses MIME sniffing')
assert.equal((await fetch(`${origin}/chat/share/does-not-exist`)).status, 404)

const snapshot = await json(await fetch(`${origin}/chat/api/share/${shareId}`))
assert.equal(snapshot.title, '要分享的对话')
assert.deepEqual(snapshot.messages.map((message) => message.id), ['share-u1', 'share-a1'], 'both turns travel with the link')
assert.equal(snapshot.readOnly, undefined, 'the flag lives in the page boot, not the payload')

// later edits do not leak into the frozen snapshot, and re-sharing refreshes in place
await fetch(`${origin}/chat/api/sessions/share-src/messages`, {
  method: 'POST',
  headers: auth,
  body: JSON.stringify({ seq: 3, message: { id: 'share-u2', role: 'user', status: 'done', text: '第二问', at: 3 } }),
})
const stillFrozen = await json(await fetch(`${origin}/chat/api/share/${shareId}`))
assert.equal(stillFrozen.messages.length, 2, 'the link keeps the snapshot it was created with')
const refreshed = await json(
  await fetch(`${origin}/chat/api/sessions/share-src/share`, { method: 'POST', headers: auth })
)
assert.equal(refreshed.share.id, shareId, 're-sharing keeps the same address')
assert.equal((await json(await fetch(`${origin}/chat/api/share/${shareId}`))).messages.length, 3, 'and updates its content')

const revoked = await json(
  await fetch(`${origin}/chat/api/sessions/share-src/share`, { method: 'DELETE', headers: auth })
)
assert.equal(revoked.revoked, 1)
assert.equal((await fetch(`${origin}/chat/share/${shareId}`)).status, 404, 'a stopped link 404s')
assert.equal((await fetch(`${origin}/chat/api/share/${shareId}`)).status, 404)
assert.equal((await json(await fetch(`${origin}/chat/api/sessions/share-src/share`, { headers: auth }))).share, null)

// share routes stay behind the page token except the public pair
assert.equal((await fetch(`${origin}/chat/api/sessions/share-src/share`, { method: 'POST' })).status, 401)

// 8.6 malformed %-encoding resolves to a clean 404, never a URIError 500
assert.equal((await fetch(`${origin}/chat/share/%zz`)).status, 404, 'malformed share id')
assert.equal((await fetch(`${origin}/chat/api/share/%zz`)).status, 404, 'malformed snapshot id')
assert.equal((await fetch(`${origin}/chat/api/sessions/%zz`, { headers: auth })).status, 404, 'malformed session id')
assert.equal((await fetch(`${origin}/chat/api/workspaces/%zz`, { headers: auth })).status, 404, 'malformed workspace id')

// 8.7 creating a session against an unknown workspace is a clean 400
// (client-supplied workspaceId used to hit a foreign-key violation -> 500)
const orphan = await fetch(`${origin}/chat/api/sessions`, {
  method: 'POST',
  headers: auth,
  body: JSON.stringify({ id: 'orphan', title: '孤儿会话', workspaceId: 'no-such-workspace' }),
})
assert.equal(orphan.status, 400, 'unknown workspace rejected with 400')
assert.match(await orphan.text(), /workspace not found/)
assert.equal((await json(await fetch(`${origin}/chat/api/sessions`, { headers: auth }))).sessions.length, 1, 'nothing was created')

// 9. account auth: the grant header replaces the API key when the account is signed in
const accountRoutes = []
let accountToken = 'dsh-account-token'
const accountCtx = {
  webServer: {
    register(route) {
      accountRoutes.push(route)
      return () => {}
    },
    getOrigin() {
      return `http://127.0.0.1:${accountServer.address().port}`
    },
  },
  logger: () => ({ info() {}, warn() {} }),
  effect: (factory) => factory(),
  // stand-in for ctx.deepseekAccount; resolveToken is origin-scoped in the real service
  get: (name) => (name === 'deepseekAccount' ? { resolveToken: async (url) => (String(url).startsWith('http://127.0.0.1') ? accountToken : undefined) } : undefined),
}
apply(accountCtx, { apiKey: 'unused-key', baseUrl: upstreamUrl, openBrowser: 'never' })
const accountServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const route =
    accountRoutes.find((entry) => entry.kind === 'exact' && entry.path === url.pathname) ??
    accountRoutes.find((entry) => entry.kind === 'prefix' && (url.pathname === entry.path || url.pathname.startsWith(`${entry.path}/`)))
  await route.handler(req, res)
})
await new Promise((resolve) => accountServer.listen(0, '127.0.0.1', resolve))
const accountOrigin = `http://127.0.0.1:${accountServer.address().port}`
const accountPage = await (await fetch(`${accountOrigin}/chat`)).text()
const accountPageToken = /name="dsh-chat-token" content="([^"]+)"/.exec(accountPage)[1]

received = null
await (await fetch(`${accountOrigin}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-chat-token': accountPageToken },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
})).text()
assert.equal(received.headers['x-dsh-auth-token'], 'dsh-account-token', 'account grant is sent on the grant header')
assert.equal(received.headers['x-api-key'], undefined, 'the API key header is not sent in account mode')

const accountState = await (await fetch(`${accountOrigin}/chat/api/state`, { headers: { 'x-dsh-chat-token': accountPageToken } })).json()
assert.equal(accountState.authKind, 'account')
assert.equal(accountState.hasAuth, true)

// account unavailable -> falls back to the API key
accountToken = undefined
await (await fetch(`${accountOrigin}/chat/api/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-chat-token': accountPageToken },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
})).text()
assert.equal(received.headers['x-api-key'], 'unused-key', 'falls back to the API key when the grant is missing')
assert.equal(received.headers['x-dsh-auth-token'], undefined)

accountServer.close()
for (const closeable of [server, upstream, failingServer, failing]) closeable.close()
rmSync(storeHome, { recursive: true, force: true })
console.log(`dsh-chat smoke: ${checks} checks passed`)
