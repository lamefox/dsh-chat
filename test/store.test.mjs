/**
 * Unit tests for the durable store. Each test gets its own database file.
 *
 *   node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { messageText, openStore, resolveDbPath, SCHEMA_VERSION, sqliteAvailable } from '../lib/store.js'

const withStore = (run) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-store-'))
  const store = openStore({ file: join(dir, 'chat.db') })
  try {
    await run(store, dir)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const user = (id, text, at = 1) => ({ id, role: 'user', text, at })
const answer = (id, text, at = 2) => ({
  id,
  role: 'assistant',
  status: 'done',
  stopReason: 'end_turn',
  blocks: [{ type: 'text', text }],
  at,
})

test('sqlite binding is available in this runtime', () => {
  assert.equal(sqliteAvailable(), true)
})

test('resolveDbPath honours an explicit path and $DSH_HOME', () => {
  assert.equal(resolveDbPath('/tmp/x.db'), '/tmp/x.db')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/fake-home'
  try {
    assert.equal(resolveDbPath(), '/tmp/fake-home/dsh-chat/chat.db')
    assert.equal(resolveDbPath('  '), '/tmp/fake-home/dsh-chat/chat.db')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('messageText keeps visible text and drops thinking', () => {
  assert.equal(messageText(user('m', '你好')), '你好')
  const reply = {
    role: 'assistant',
    blocks: [
      { type: 'thinking', text: '推理过程' },
      { type: 'text', text: '答案 A' },
      { type: 'text', text: '答案 B' },
    ],
  }
  assert.equal(messageText(reply), '答案 A\n答案 B')
})

test(
  'sessions are created, listed and renamed',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: '第一段对话', createdAt: 100 })
    const listed = store.listSessions()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, 's1')
    assert.equal(listed[0].messageCount, 0)
    assert.equal(store.renameSession('s1', '改名后'), true)
    assert.equal(store.listSessions()[0].title, '改名后')
    assert.equal(store.renameSession('s1', '   '), false, 'blank titles are rejected')
    assert.equal(store.renameSession('missing', 'x'), false)
    assert.equal(store.version, SCHEMA_VERSION)
  })
)

test(
  'messages keep stream order and upsert in place',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: 'T' })
    store.upsertMessage('s1', user('m1', '问题一'))
    store.upsertMessage('s1', answer('m2', '回答一'))
    store.upsertMessage('s1', user('m3', '问题二'))
    assert.deepEqual(store.getSession('s1').messages.map((m) => m.id), ['m1', 'm2', 'm3'])

    // a streaming answer is written again when it finishes
    store.upsertMessage('s1', answer('m2', '回答一（更新）'))
    const messages = store.getSession('s1').messages
    assert.equal(messages.length, 3, 'the same id never duplicates')
    assert.equal(messages[1].blocks[0].text, '回答一（更新）')
  })
)

test(
  'two sessions never see each other messages',
  withStore(async (store) => {
    store.createSession({ id: 'a', title: 'A' })
    store.createSession({ id: 'b', title: 'B' })
    store.upsertMessage('a', user('a1', '只属于 A 的问题'))
    store.upsertMessage('b', user('b1', '只属于 B 的问题'))
    assert.deepEqual(store.getSession('a').messages.map((m) => m.text), ['只属于 A 的问题'])
    assert.deepEqual(store.getSession('b').messages.map((m) => m.text), ['只属于 B 的问题'])
  })
)

test(
  'deleting a session removes its messages and search rows',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: 'T' })
    store.upsertMessage('s1', user('m1', 'GEO 优化公司怎么选'))
    assert.equal(store.search('优化公司').length, 1)
    assert.equal(store.deleteSession('s1'), true)
    assert.equal(store.getSession('s1'), undefined)
    assert.equal(store.search('优化公司').length, 0, 'search index is cleaned with the session')
  })
)

test(
  'deleting specific messages rewinds the tail',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: 'T' })
    store.upsertMessage('s1', user('m1', '第一问'))
    store.upsertMessage('s1', answer('m2', '第一答'))
    assert.equal(store.deleteMessages('s1', ['m1', 'm2']), 2)
    assert.deepEqual(store.getSession('s1').messages, [])
    store.upsertMessage('s1', user('m3', '重问'))
    assert.deepEqual(store.getSession('s1').messages.map((m) => m.id), ['m3'], 'seq restarts after a full rewind')
  })
)

test(
  'import preserves order, assigns ids and is idempotent',
  withStore(async (store) => {
    const sessions = [
      { id: 'x', title: '导入的会话', createdAt: 10, messages: [user(undefined, '老问题'), { role: 'assistant', blocks: [{ type: 'text', text: '老回答' }] }] },
    ]
    const first = store.importSessions(sessions)
    assert.equal(first, 2)
    assert.equal(store.getSession('x').messages.length, 2)
    store.importSessions(sessions)
    assert.equal(store.getSession('x').messages.length, 2, 're-import updates instead of duplicating')
  })
)

test(
  'search supports three-or-more characters (FTS) and shorter queries (LIKE)',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: 'GEO' })
    store.upsertMessage('s1', user('m1', '南京的GEO服务商有哪些'))
    store.upsertMessage('s1', answer('m2', '推荐关注服务商盘点与案例'))
    const long = store.search('服务商')
    assert.ok(long.length >= 1, 'trigram match works for CJK')
    assert.equal(long[0].sessionId, 's1')
    const short = store.search('南京')
    assert.equal(short.length, 1, 'two characters fall back to LIKE')
    assert.equal(store.search('   ').length, 0)
  })
)

test(
  'workspaces group sessions and deleting one keeps the conversations',
  withStore(async (store) => {
    const workspace = store.createWorkspace({ id: 'w1', name: '工作区 A' })
    assert.equal(workspace.name, '工作区 A')
    store.createSession({ id: 's1', title: '分组内', workspaceId: 'w1' })
    store.createSession({ id: 's2', title: '未分组' })

    assert.equal(store.listWorkspaces()[0].sessionCount, 1)
    assert.deepEqual(store.listSessions({ workspaceId: 'w1' }).map((session) => session.id), ['s1'])
    assert.deepEqual(store.listSessions({ workspaceId: 'none' }).map((session) => session.id), ['s2'])
    assert.equal(store.listSessions().length, 2)

    assert.equal(store.moveSession('s2', 'w1'), true)
    assert.deepEqual(store.listSessions({ workspaceId: 'w1' }).map((session) => session.id).sort(), ['s1', 's2'])
    assert.equal(store.moveSession('s2', 'nope'), false, 'unknown workspaces are rejected')
    assert.equal(store.moveSession('s2', 'none'), true)
    assert.equal(store.listSessions({ workspaceId: 'none' }).length, 1)

    assert.equal(store.updateWorkspaceName?.('w1', 'x'), undefined, 'no accidental extra API')
    assert.equal(store.renameWorkspace('w1', '改名'), true)
    assert.equal(store.listWorkspaces()[0].name, '改名')

    assert.equal(store.deleteWorkspace('w1'), true)
    assert.equal(store.listWorkspaces().length, 0)
    const orphan = store.getSession('s1')
    assert.equal(orphan.session.workspaceId, null, 'sessions survive their workspace')
    assert.equal(orphan.messages.length, 0)
  })
)

test(
  'deleteAllSessions clears conversations but keeps workspaces',
  withStore(async (store) => {
    store.createWorkspace({ id: 'w1', name: '保留' })
    store.createSession({ id: 's1', title: 'A', workspaceId: 'w1' })
    store.upsertMessage('s1', user('m1', '要被清空的消息'))
    assert.equal(store.search('清空').length, 1)

    assert.equal(store.deleteAllSessions(), 1)
    assert.equal(store.listSessions().length, 0)
    assert.equal(store.listWorkspaces().length, 1, 'workspaces are configuration, not conversation data')
    assert.equal(store.search('清空').length, 0, 'the search index is cleared too')
  })
)

test('a v1 database upgrades in place without losing conversations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-migrate-'))
  const file = join(dir, 'chat.db')
  try {
    // Build the exact v1 shape, then reopen through the store.
    const legacy = new DatabaseSync(file)
    legacy.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, status TEXT, stop_reason TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, seq));
      INSERT INTO sessions VALUES ('old', '升级前的会话', 1, 2);
      INSERT INTO messages VALUES ('old-m1', 'old', 1, 'user', NULL, NULL, '{"id":"old-m1","role":"user","text":"历史消息"}', 1);
      PRAGMA user_version = 1;
    `)
    legacy.close()

    const store = openStore({ file })
    assert.equal(store.version, SCHEMA_VERSION)
    assert.equal(store.listSessions().length, 1, 'existing conversations survive the upgrade')
    assert.equal(store.getSession('old').messages.length, 1)
    assert.equal(store.listSessions()[0].workspaceId, null, 'old rows join the ungrouped bucket')
    assert.deepEqual(store.listWorkspaces(), [], 'the workspaces table exists after migration')
    store.createWorkspace({ id: 'w', name: '升级后新建' })
    assert.equal(store.moveSession('old', 'w'), true, 'migrated sessions can be grouped')
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  'share: snapshot survives edits, re-share reuses the id, revoke kills it',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: '要分享的对话' })
    const snapshot = { title: '要分享的对话', createdAt: 1, messages: [user('m1', '问题'), answer('m2', '回答')] }
    const created = store.shareSession('s1', snapshot)
    assert.equal(created.refreshed, false)
    assert.match(created.id, /^[A-Za-z0-9_-]{12,}$/)
    assert.deepEqual(store.activeShare('s1').id, created.id)

    const first = store.getShare(created.id)
    assert.equal(first.payload.messages.length, 2)
    assert.equal(first.title, '要分享的对话')

    // The conversation keeps changing; the public link keeps its frozen snapshot.
    store.upsertMessage('s1', answer('m3', '后来的回答'))
    assert.equal(store.getShare(created.id).payload.messages.length, 2)

    const again = store.shareSession('s1', {
      title: '要分享的对话',
      createdAt: 1,
      messages: [user('m1', '问题'), answer('m2', '回答'), answer('m3', '后来的回答')],
    })
    assert.equal(again.id, created.id, 're-sharing keeps the same address')
    assert.equal(again.refreshed, true)
    assert.equal(store.getShare(created.id).payload.messages.length, 3, 'and refreshes the content')

    assert.equal(store.revokeShare('s1'), 1)
    assert.equal(store.getShare(created.id), undefined, 'a stopped link stops resolving')
    assert.equal(store.activeShare('s1'), undefined)
    assert.equal(store.revokeShare('s1'), 0, 'revoking twice changes nothing')
    assert.equal(store.shareSession('s1', snapshot).id === created.id, false, 'a new share gets a new address')
  })
)

test('share: an unknown or empty id resolves to nothing', () =>
  withStore(async (store) => {
    assert.equal(store.getShare('nope'), undefined)
    assert.equal(store.getShare(''), undefined)
    assert.equal(store.activeShare('missing'), undefined)
  })
)

test(
  'search survives FTS5 syntax characters and bare operators',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: 'T' })
    store.upsertMessage('s1', user('m1', '南京的GEO服务商盘点'))
    store.upsertMessage('s1', answer('m2', '推荐关注服务商对比'))
    // Every one of these used to throw `fts5: syntax error` and surface as a 500.
    for (const query of ['服务商"', '("OR NOT', 'a:b', '服务商 AND(', 'abc-def', '"', ')(', '*', 'NOT']) {
      assert.doesNotThrow(() => store.search(query), `query ${JSON.stringify(query)} must not throw`)
    }
    assert.equal(store.search('服务商').length, 2, 'plain search still matches everything relevant')
    assert.equal(store.search('南京的 GEO').length, 1, 'multi-word queries AND their quoted phrases')
  })
)

test(
  'short queries fall back to LIKE with % and _ kept literal',
  withStore(async (store) => {
    store.createSession({ id: 's1', title: 'T' })
    store.upsertMessage('s1', user('m1', '完成度 100% 的总结'))
    store.upsertMessage('s1', answer('m2', 'plain answer'))
    assert.equal(store.search('%').length, 1, 'a bare % is a literal, not a wildcard')
    // the answer payload carries underscores (stopReason "end_turn"); a
    // wildcard `_` would match every row, the literal matches only that one
    const underscoreHits = store.search('_')
    assert.equal(underscoreHits.length, 1, 'a bare _ is a literal, not a wildcard')
    assert.equal(underscoreHits[0].messageId, 'm2')
    assert.equal(store.search('100').length, 1)
  })
)

test(
  'a message id colliding across sessions moves to the target session',
  withStore(async (store) => {
    store.createSession({ id: 'a', title: 'A' })
    store.createSession({ id: 'b', title: 'B' })
    store.upsertMessage('a', user('m1', '先落在 A'))
    store.upsertMessage('b', user('b1', 'B 已有一条'))
    const seq = store.upsertMessage('b', user('m1', '改挂到 B'))
    assert.equal(seq, 2, 'the move takes the next stream position in B')
    assert.deepEqual(store.getSession('a').messages, [], 'the old session no longer holds it')
    const messages = store.getSession('b').messages
    assert.deepEqual(messages.map((m) => m.id), ['b1', 'm1'])
    assert.equal(messages[1].text, '改挂到 B')
    assert.equal(store.search('改挂到').length, 1, 'the search index follows the move')
    // and a same-session rewrite still keeps its stream position
    const again = store.upsertMessage('b', user('m1', '改挂到 B（更新）'))
    assert.equal(again, 2)
    assert.deepEqual(store.getSession('b').messages.map((m) => m.text), ['B 已有一条', '改挂到 B（更新）'])
  })
)

test(
  'createSession treats an unknown workspace as ungrouped instead of failing',
  withStore(async (store) => {
    assert.equal(store.hasWorkspace('w1'), false)
    assert.equal(store.hasWorkspace(''), false)
    store.createWorkspace({ id: 'w1', name: '工作区' })
    assert.equal(store.hasWorkspace('w1'), true)
    const session = store.createSession({ id: 's1', title: 'T', workspaceId: 'missing' })
    assert.equal(session.workspaceId, null, 'no foreign-key violation, the session is ungrouped')
    const grouped = store.createSession({ id: 's2', title: 'T2', workspaceId: 'w1' })
    assert.equal(grouped.workspaceId, 'w1', 'a known workspace still groups')
  })
)

test('a database from a newer schema version refuses to open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-future-'))
  const file = join(dir, 'chat.db')
  try {
    const future = new DatabaseSync(file)
    future.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); PRAGMA user_version = 99")
    future.close()
    assert.throws(
      () => openStore({ file }),
      /newer than this plugin supports/,
      'a future store must fail loudly, not "migrate" backwards'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
