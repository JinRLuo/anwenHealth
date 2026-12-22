const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { randomBytes } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { repository } = require('../../server/repository')
const { diskStorage, ossStorage, ossOptions, vault } = require('../../server/storage')
const { recognize } = require('../../server/ocr')
const { pdf, source } = require('../miniprogram/fake-files')

function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'anwen-test-'))
  const objects = join(dir, 'objects')
  const config = { storage: diskStorage(objects), database: join(dir, 'test.sqlite'), namespace: 'test', key: randomBytes(32) }
  let repo = repository(config)
  t.after(() => { repo.close(); fs.rmSync(dir, { recursive: true }) })
  const auth = repo.session('wx-user')
  const owner = repo.authorize('Bearer ' + auth.token)
  function change(action, input) {
    return repo.mutate(owner, { revision: repo.snapshot(owner).revision, action, input }).result
  }
  function restart() {
    repo.close()
    repo = repository(config)
    return repo
  }
  return { repo, objects, dir, config, owner, change, restart }
}

const visit = { kind: '住院', org: '虚构医院', dept: '样本科', start: '2026-01-01' }
const fields = { ...visit, type: '检查', title: '病理检查报告', date: '2026-01-02', status: 'ok' }

test('500 MB 按账号计算，暂存和最近删除占空间，最后一份并发上传只允许一次', async t => {
  const { repo, config, owner, change } = setup(t)
  const other = repo.session('other').account
  const unit = 1024 ** 2
  // Simulate a nearly full account without writing half a gigabyte of test data.
  const db = new DatabaseSync(config.database)
  try {
    const insert = db.prepare('INSERT INTO originals(id, owner, digest, ext, size, expires) VALUES(?,?,?,\'pdf\',?,?)')
    for (let i = 0; i < 50; i++) {
      insert.run('seed' + i, owner, 'seed' + i, 10 * unit - (i === 0 ? pdf.length : 0), Date.now() + 3600000)
    }
  } finally { db.close() }
  const tooMuch = { status: 413, message: /500 MB/ }
  await assert.rejects(repo.stage(owner, Buffer.concat([pdf, Buffer.alloc(1)])), tooMuch)
  const [first, second] = await Promise.allSettled([repo.stage(owner, pdf), repo.stage(owner, pdf)])
  assert.equal(first.status, 'fulfilled')
  assert.equal(second.status, 'rejected')
  assert.equal(second.reason.status, 413)
  assert.equal(repo.usage(owner).bytes, 500 * unit)
  await repo.stage(other, pdf)
  assert.equal(repo.usage(other).bytes, pdf.length)
  const { doc } = change('importFile', { ...source, ...first.value })
  change('removeDoc', doc.id)
  await assert.rejects(repo.stage(owner, pdf), tooMuch)
  change('purgeDoc', doc.id)
  await repo.collect()
  assert.equal(repo.usage(owner).bytes, 500 * unit - pdf.length)
  await repo.stage(owner, pdf)
})

test('超过 10 MB 的新文件不能上传，旧版本已经保存的同等大小原件仍可读取', async t => {
  const { repo, config, owner } = setup(t)
  const bytes = Buffer.alloc(10 * 1024 ** 2 + 1)
  pdf.copy(bytes)
  await assert.rejects(repo.stage(owner, bytes), { status: 413, message: /10 MB/ })
  assert.equal(repo.usage(owner).count, 0)
  const crypto = vault(config.key)
  const id = 'legacy'
  const doc = { id: 'd1', status: 'ok', ext: 'pdf', size: bytes.length }
  const state = { revision: 2, visits: [], docs: [doc] }
  const db = new DatabaseSync(config.database)
  try {
    db.prepare('INSERT INTO originals(id, owner, doc, digest, ext, size, ready) VALUES(?,?,?,?,?,?,1)')
      .run(id, owner, doc.id, 'legacy', doc.ext, doc.size)
    db.prepare('INSERT INTO archives VALUES(?,?)').run(owner, crypto.seal('archive:' + owner, JSON.stringify(state)))
  } finally { db.close() }
  await config.storage.put(id, crypto.seal(owner + ':' + id, bytes))
  assert.deepEqual((await repo.original(owner, doc.id)).bytes, bytes)
})

test('原件加密、重启恢复、按账号隔离、防止并发覆盖、回收站及异步清除', async t => {
  const { repo, objects, dir, config, owner, change, restart } = setup(t)
  const other = repo.session('other').account
  const v = change('saveVisit', visit)
  const staged = await repo.stage(owner, pdf)
  const input = { ...source, ...staged, visitId: v.id }
  assert.throws(() => repo.mutate(other, { action: 'importFile', input, revision: 1 }), /过期/)
  const { doc } = change('importFile', input)
  assert.equal(doc.path, undefined)
  assert.throws(() => change('removeVisit', v.id), /关联/)
  assert.throws(() => repo.mutate(owner, { action: 'removeDoc', input: doc.id, revision: 1 }), /更新/)
  await assert.rejects(repo.original(other, doc.id), /未找到/)
  const duplicate = change('importFile', { ...input, ...await repo.stage(owner, pdf) })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.doc.id, doc.id)
  await repo.collect()
  assert.deepEqual(fs.readdirSync(objects), [staged.ticket])
  const saved = change('saveDoc', { ...fields, id: doc.id, recognizedText: '敏感全文', ext: 'jpg' })
  assert.equal(saved.ext, 'pdf')
  assert.equal(saved.recognizedText, undefined)
  change('removeDoc', doc.id)
  await assert.rejects(repo.original(owner, doc.id), /未找到/)
  assert.equal(change('restoreDoc', doc.id).status, 'ok')
  assert.throws(() => repository({ ...config, key: randomBytes(32) }), /不匹配/)
  const reopened = restart()
  assert.equal(reopened.snapshot(owner).docs[0].title, fields.title)
  assert.deepEqual((await reopened.original(owner, doc.id)).bytes, pdf)
  for (const file of fs.readdirSync(dir).filter(n => n.includes('sqlite'))) {
    assert.ok(!fs.readFileSync(join(dir, file)).includes(visit.org))
  }
  const path = join(objects, staged.ticket)
  const sealed = fs.readFileSync(path)
  assert.ok(!sealed.includes(pdf))
  sealed[12] ^= 1
  fs.writeFileSync(path, sealed)
  await assert.rejects(reopened.original(owner, doc.id))
  change('removeDoc', doc.id)
  change('purgeDoc', doc.id)
  change('removeVisit', v.id)
  assert.deepEqual(reopened.snapshot(owner).docs, [])
  await reopened.collect()
  assert.deepEqual(fs.readdirSync(objects), [])
})

test('旧档案整体导入失败时回滚，重试保留就诊关联、来源和删除状态，禁止覆盖', async t => {
  const { repo, owner, change } = setup(t)
  const file = await repo.stage(owner, pdf)
  const prior = { ...source, ...file, ...fields, visitId: 'v32', status: 'trash', previousStatus: 'ok', deletedAt: 42 }
  const old = { docs: [prior], visits: [{ ...visit, id: 'v32', createdAt: 21 }] }
  assert.throws(() => change('migrate', { ...old, docs: [{ ...prior, ticket: 'invalid' }, prior] }), /过期/)
  assert.equal(repo.snapshot(owner).revision, 1)
  change('migrate', old)
  const { visits, docs } = repo.snapshot(owner)
  assert.equal(visits[0].createdAt, 21)
  assert.equal(docs[0].visitId, visits[0].id)
  assert.equal(docs[0].status, 'trash')
  assert.equal(docs[0].deletedAt, 42)
  assert.equal(change('restoreDoc', docs[0].id).title, fields.title)
  assert.throws(() => change('migrate', old), /无法覆盖/)
})

test('OSS 使用广州内网和无业务信息的对象名，上传失败不会写入档案', async t => {
  const { repo, config, owner } = setup(t)
  const host = ossOptions.bucket + '.' + new URL(ossOptions.endpoint).host
  assert.equal(host, 'anwen-health.oss-cn-guangzhou-internal.aliyuncs.com')
  assert.equal(ossOptions.authorizationV4, true)
  const put = t.mock.fn(async () => { throw new Error('storage unavailable') })
  config.storage.put = ossStorage({ put }).put
  await assert.rejects(repo.stage(owner, pdf), /unavailable/)
  const [name, bytes] = put.mock.calls[0].arguments
  assert.match(name, /^originals\/v1\/[a-f0-9]{64}$/)
  assert.ok(!bytes.includes(pdf))
  assert.deepEqual(repo.snapshot(owner).docs, [])
})

test('真实离线中文 OCR 读取项目公开分享封面，损坏图片可安全失败', async () => {
  const bytes = fs.readFileSync(join(__dirname, '../../miniprogram/assets/share-card.jpg'))
  assert.match((await recognize(bytes)).replace(/\s/g, ''), /健康档案管家/)
  await assert.rejects(recognize(Buffer.from('broken')), /手动填写/)
})

test('在线备份能恢复已提交的档案，登录会话不随备份恢复', async t => {
  const { backupToOSS } = require('../../server/backup')
  const { vault } = require('../../server/storage')
  const { repo, change, config, dir, owner } = setup(t)
  const saved = change('saveVisit', visit)
  const session = repo.session('wx-user')
  const target = join(dir, 'restore.sqlite')
  const name = await backupToOSS(config.database, config.key, {
    async put(_, bytes) {
      assert.ok(!bytes.includes('SQLite format'))
      fs.writeFileSync(target, vault(config.key).open('backup:v1', bytes))
    }
  })
  assert.match(name, /^backups\/v1\//)
  const restored = repository({ ...config, database: target })
  try {
    assert.deepEqual(restored.snapshot(owner).visits, [saved])
    assert.throws(() => restored.authorize('Bearer ' + session.token), /登录/)
  } finally { restored.close() }
})

test('实例角色暂不可用时拒绝写入，绑定后按需恢复，绝不切换到磁盘', async () => {
  const { roleStorage } = require('../../server/storage')
  const data = new Map()
  let calls = 0
  const storage = roleStorage(undefined, async () => {
    if (!calls++) throw new Error('no role')
    return {
      put: (key, value) => data.set(key, value),
      get: key => ({ content: data.get(key) }),
      delete: key => data.delete(key)
    }
  })
  await assert.rejects(storage.put('sample', pdf), /no role/)
  assert.equal(data.size, 0)
  await storage.put('sample', pdf)
  assert.deepEqual(await storage.get('sample'), pdf)
  await storage.delete('sample')
  assert.equal(data.size, 0)
  assert.equal(calls, 2)
})
