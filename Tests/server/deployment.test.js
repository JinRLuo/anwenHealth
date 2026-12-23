const test = require('node:test')
const assert = require('node:assert/strict')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const { repository } = require('../../server/repository')
const { vault } = require('../../server/storage')
const { snapshot } = require('../../backend/deploy/snapshot.cjs')
const { encode, decode } = require('../../backend/deploy/mysql-backup.cjs')

test('切换快照排除登录会话，拒绝覆盖，变更业务数据时中止切换', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'anwen-switch-'))
  const database = join(dir, 'live.sqlite')
  const target = join(dir, 'offline.sqlite')
  const repo = repository({ database, key: randomBytes(32), namespace: 'test' })
  t.after(() => {
    repo.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const owner = repo.session('first').account
  await snapshot(database, target, false)
  const db = new DatabaseSync(target, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0)
  } finally { db.close() }
  await assert.rejects(snapshot(database, target, false), /拒绝覆盖/)
  repo.session('first')
  await snapshot(database, target, true)
  repo.mutate(owner, { revision: 1, action: 'saveVisit', input: {
    kind: '体检', org: '合成示例', start: '2026-01-01'
  } })
  await assert.rejects(snapshot(database, target, true), /取消切换/)
})

test('MySQL 备份可回读，拒绝损坏的密文、错误密钥及缺少表的输入', () => {
  const v = vault(randomBytes(32))
  const sql = Buffer.from('CREATE TABLE `archive_config` (id int);')
  const sealed = encode(v, sql)
  assert.deepEqual(decode(v, sealed), sql)
  assert.throws(() => decode(vault(randomBytes(32)), sealed))
  sealed[16] ^= 1
  assert.throws(() => decode(v, sealed))
  assert.throws(() => encode(v, Buffer.alloc(0)))
})
