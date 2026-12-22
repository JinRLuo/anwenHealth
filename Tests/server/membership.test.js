const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { randomBytes, createHash, createCipheriv } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { repository } = require('../../server/repository')
const { diskStorage, vault } = require('../../server/storage')
const { virtualPayment, wechatPush, hmac } = require('../../server/payment')
const { backupToOSS } = require('../../server/backup')
const { plan, MB, GB, day, quotaFor } = require('../../miniprogram/services/plans')
const { pdf, source } = require('../miniprogram/fake-files')

function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'anwen-member-'))
  const config = {
    storage: diskStorage(join(dir, 'objects')),
    database: join(dir, 'test.sqlite'),
    namespace: 'test',
    key: randomBytes(32)
  }
  const repo = repository(config)
  t.after(() => { repo.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  async function uploadFirst(owner, extra = Buffer.alloc(0)) {
    const staged = await repo.stage(owner, Buffer.concat([pdf, extra]))
    return repo.mutate(owner, {
      revision: repo.snapshot(owner).revision,
      action: 'importFile',
      input: { ...source, ...staged }
    }).result
  }
  return { repo, config, dir, uploadFirst }
}

function sha1(...parts) {
  return createHash('sha1').update(parts.map(String).sort().join('')).digest('hex')
}

function encryptWechat(aesKey, appid, body) {
  const key = Buffer.from(aesKey + '=', 'base64')
  const msg = Buffer.from(JSON.stringify(body))
  const len = Buffer.alloc(4)
  len.writeUInt32BE(msg.length, 0)
  const raw = Buffer.concat([randomBytes(16), len, msg, Buffer.from(appid)])
  const pad = 32 - (raw.length % 32)
  const padded = Buffer.concat([raw, Buffer.alloc(pad, pad)])
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64')
}

test('空间档位数值：默认 500 MB、邀请 +200 MB 最多 10 次、受邀 +200 MB、会员 20 GB', () => {
  assert.equal(quotaFor(), 500 * MB)
  assert.equal(quotaFor({ spaceInvites: 1 }), 700 * MB)
  assert.equal(quotaFor({ spaceInvites: 10 }), 2500 * MB)
  assert.equal(quotaFor({ spaceInvites: 15 }), 2500 * MB)
  assert.equal(quotaFor({ spaceInvites: 0, invited: true }), 700 * MB)
  assert.equal(quotaFor({ spaceInvites: 10, invited: true }), 2700 * MB)
  assert.equal(quotaFor({ member: true, spaceInvites: 0 }), 20 * GB)
  assert.equal(plan.products.first.price, 3000)
  assert.equal(plan.products.renew.price, 4800)
})

test('邀请流程：新用户上传首份资料后双方各得 200 MB，防自邀、老用户和超上限刷空间', async t => {
  const { repo, config, uploadFirst } = setup(t)
  const inviter = repo.session('wx-inviter', 'sk-inviter').account
  const code = repo.account(inviter).inviteCode
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/)

  // 自己填自己的邀请码无效，老用户再次登录带邀请码也无效
  repo.session('wx-inviter', 'sk2', code)
  assert.equal(repo.account(inviter).invited, false)
  assert.equal(repo.account(inviter).invitePending, false)

  const oldUser = repo.session('wx-old').account
  repo.session('wx-old', '', code)
  assert.equal(repo.account(oldUser).invitePending, false)

  // 新用户通过邀请码注册，上传前双方都不发放空间
  const invitee = repo.session('wx-u1', 'sk-u1', code.toLowerCase()).account
  assert.equal(repo.account(invitee).quota, 500 * MB)
  assert.equal(repo.account(invitee).invitePending, true)
  assert.equal(repo.account(inviter).quota, 500 * MB)
  assert.equal(repo.account(inviter).invites.pending, 1)
  assert.equal(repo.account(inviter).invites.done, 0)

  // 上传首份资料后双方同时生效，重复上传不重复发放
  await uploadFirst(invitee, Buffer.from('1'))
  assert.equal(repo.account(invitee).quota, 700 * MB)
  assert.equal(repo.account(invitee).invited, true)
  assert.equal(repo.account(invitee).invitePending, false)
  assert.equal(repo.account(inviter).quota, 700 * MB)
  assert.equal(repo.account(inviter).invites.done, 1)
  assert.equal(repo.account(inviter).invites.space, 1)
  assert.equal(repo.account(inviter).invites.pending, 0)

  await uploadFirst(invitee, Buffer.from('2'))
  assert.equal(repo.account(inviter).invites.done, 1)
  assert.equal(repo.account(inviter).quota, 700 * MB)

  // 动态配额在上传校验中生效：700 MB 账号可突破 500 MB，但不能超过 700 MB
  const db = new DatabaseSync(config.database)
  try {
    db.prepare('INSERT INTO originals(id, owner, digest, ext, size, expires) VALUES(?,?,?,\'pdf\',?,?)')
      .run('big', inviter, 'big', 700 * MB - pdf.length, Date.now() + 3600000)
  } finally { db.close() }
  await assert.rejects(repo.stage(inviter, Buffer.concat([pdf, Buffer.alloc(1)])), { status: 413, message: /700 MB/ })
  await repo.stage(inviter, pdf)

  // 邀请满 10 位达到 2.5 GB 上限，第 11 位被邀请人仍得 200 MB，邀请人不再增加空间
  for (let i = 2; i <= 11; i++) {
    const u = repo.session('wx-u' + i, '', code).account
    await uploadFirst(u, Buffer.from('u' + i))
  }
  assert.equal(repo.account(inviter).invites.done, 11)
  assert.equal(repo.account(inviter).invites.space, 10)
  assert.equal(repo.account(inviter).quota, 2500 * MB)
  const u11 = repo.session('wx-u11').account
  assert.equal(repo.account(u11).quota, 700 * MB)
})

test('会员首年与续费定价、幂等发货、会员期邀请不延时长只计永久空间及到期后保留只读', async t => {
  const { repo, config, uploadFirst } = setup(t)
  const openid = 'wx-vip'
  const owner = repo.session(openid, 'sk-vip').account
  const code = repo.account(owner).inviteCode

  // 先做 1 次免费邀请，获得 200 MB 永久空间
  const freeFriend = repo.session('wx-f0', '', code).account
  await uploadFirst(freeFriend, Buffer.from('f0'))
  assert.equal(repo.account(owner).quota, 700 * MB)

  // 首年下单应为 30 元
  assert.equal(repo.account(owner).offer.id, 'anwen_vip_year_first')
  assert.equal(repo.account(owner).offer.price, 3000)
  const first = repo.createOrder(owner, 0)
  assert.equal(first.product, 'anwen_vip_year_first')
  assert.equal(first.price, 3000)

  const deliver = (order, overrides = {}) => ({
    Event: 'xpay_goods_deliver_notify',
    OpenId: openid,
    OutTradeNo: order.id,
    Env: 0,
    GoodsInfo: { ProductId: order.product, Quantity: 1, OrigPrice: order.price, ActualPrice: order.price },
    WeChatPayInfo: { MchOrderNo: 'mch-' + order.id, TransactionId: 'tx-' + order.id },
    ...overrides
  })

  // 异常回调被拒绝
  assert.throws(() => repo.fulfill(deliver(first, { OpenId: 'other' })), { status: 409 })
  assert.throws(() => repo.fulfill(deliver(first, { Env: 1 })), { status: 409 })
  assert.throws(() => repo.fulfill(deliver(first, { GoodsInfo: { ProductId: 'other', Quantity: 1 } })), { status: 409 })
  assert.throws(() => repo.fulfill(deliver(first, { GoodsInfo: { ProductId: first.product, Quantity: 2 } })), { status: 409 })
  assert.throws(() => repo.fulfill(deliver(first, { GoodsInfo: { ProductId: first.product, Quantity: 1, OrigPrice: 100 } })), { status: 409 })
  assert.throws(() => repo.fulfill(deliver({ id: 'missing', product: first.product, price: first.price })), { status: 404 })

  // 正常发货 + 重复推送幂等
  const done1 = repo.fulfill(deliver(first))
  assert.equal(done1.duplicate, false)
  const until1 = repo.account(owner).memberUntil
  assert.equal(repo.account(owner).member, true)
  assert.equal(repo.account(owner).quota, 20 * GB)
  assert.equal(repo.account(owner).offer.id, 'anwen_vip_year')
  assert.equal(repo.account(owner).offer.price, 4800)

  const dup = repo.fulfill(deliver(first))
  assert.equal(dup.duplicate, true)
  assert.equal(repo.account(owner).memberUntil, until1)

  // 续费下单 48 元，在原到期时间上顺延 365 天
  const renew = repo.createOrder(owner, 0)
  assert.equal(renew.product, 'anwen_vip_year')
  assert.equal(renew.price, 4800)
  repo.fulfill(deliver(renew))
  assert.equal(repo.account(owner).memberUntil, until1 + 365 * day)

  // 会员期内邀请好友不延长会员期，仍累计永久免费空间
  const beforeInvites = repo.account(owner).memberUntil
  const f = repo.session('wx-mf-1', '', code).account
  await uploadFirst(f, Buffer.from('mf1'))
  assert.equal(repo.account(owner).memberUntil, beforeInvites)
  assert.equal(repo.account(owner).invites.space, 2) // 免费期 1 次 + 会员期 1 次

  // 会员存入一份真实文件 + 模拟已用 1 GB，然后会员到期
  const { doc } = await uploadFirst(owner, Buffer.from('vip-doc'))
  const db = new DatabaseSync(config.database)
  try {
    db.prepare('UPDATE accounts SET member_until=? WHERE owner=?').run(Date.now() - 1000, owner)
    db.prepare('INSERT INTO originals(id, owner, digest, ext, size, expires) VALUES(?,?,?,\'pdf\',?,?)')
      .run('vip-used', owner, 'vip-used', GB, Date.now() + 3600000)
  } finally { db.close() }

  // 到期后空间回到 500 MB + 2 * 200 MB = 900 MB；超额不能上传新文件，但原件仍可读
  assert.equal(repo.account(owner).member, false)
  assert.equal(repo.account(owner).quota, 900 * MB)
  await assert.rejects(repo.stage(owner, pdf), { status: 413, message: /900 MB/ })
  const read = await repo.original(owner, doc.id)
  assert.equal(read.ext, 'pdf')
})

test('虚拟支付签名与微信消息推送验签（明文与加密模式）', () => {
  const disabled = virtualPayment()
  assert.equal(disabled.enabled, false)
  assert.throws(() => disabled.sign({ id: 'o1', product: 'p1', price: 3000 }, 'sk'), { status: 503 })

  const pay = virtualPayment({ offerId: '1450000001', appKey: 'secret-key', env: 1 })
  assert.equal(pay.enabled, true)
  const signed = pay.sign({ id: 'AWorder1', product: 'anwen_vip_year_first', price: 3000 }, 'session-key-raw')
  assert.equal(signed.mode, 'short_series_goods')
  assert.deepEqual(JSON.parse(signed.signData), {
    offerId: '1450000001', buyQuantity: 1, env: 1, currencyType: 'CNY',
    productId: 'anwen_vip_year_first', goodsPrice: 3000, outTradeNo: 'AWorder1', attach: ''
  })
  assert.equal(signed.paySig, hmac('secret-key', 'requestVirtualPayment&' + signed.signData))
  assert.equal(signed.signature, hmac('session-key-raw', signed.signData))
  assert.throws(() => pay.sign({ id: 'o1', product: 'p1', price: 3000 }, ''), { status: 401 })

  // 明文模式
  const token = 'push-token-123'
  const plainPush = wechatPush({ token })
  const ts = '1700000000'
  const nonce = '987654'
  const sig = sha1(token, ts, nonce)
  assert.deepEqual(plainPush.read('GET', { signature: sig, timestamp: ts, nonce, echostr: 'hello' }, Buffer.alloc(0)),
    { echostr: 'hello' })
  assert.throws(() => plainPush.read('GET', { signature: 'bad', timestamp: ts, nonce, echostr: 'hello' }, Buffer.alloc(0)),
    { status: 401 })
  const payload = { Event: 'xpay_goods_deliver_notify', OutTradeNo: 'AW1' }
  assert.deepEqual(plainPush.read('POST', { signature: sig, timestamp: ts, nonce }, Buffer.from(JSON.stringify(payload))),
    payload)

  // 安全（加密）模式
  const aesKey = randomBytes(32).toString('base64').replace(/=+$/, '')
  const appid = 'wx1778d244b58c1cb4'
  const encPush = wechatPush({ token, aesKey, appid })
  const encrypted = encryptWechat(aesKey, appid, payload)
  const msgSig = sha1(token, ts, nonce, encrypted)
  assert.deepEqual(
    encPush.read('POST', { signature: sig, msg_signature: msgSig, timestamp: ts, nonce }, Buffer.from(JSON.stringify({ Encrypt: encrypted }))),
    payload
  )
  assert.throws(() =>
    encPush.read('POST', { signature: sig, msg_signature: 'wrong', timestamp: ts, nonce }, Buffer.from(JSON.stringify({ Encrypt: encrypted }))),
    { status: 401 }
  )
  const wrongApp = encryptWechat(aesKey, 'wx-other', payload)
  assert.throws(() =>
    encPush.read('POST', { signature: sig, msg_signature: sha1(token, ts, nonce, wrongApp), timestamp: ts, nonce }, Buffer.from(JSON.stringify({ Encrypt: wrongApp }))),
    { status: 401 }
  )
})

test('升级旧库兼容与备份保留会员和邀请记录、不备份 session_key', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'anwen-upgrade-'))
  const dbPath = join(dir, 'legacy.sqlite')
  const key = randomBytes(32)
  const crypto = vault(key)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  // 构造升级前的旧表结构（无 secret 列、无 accounts/referrals/orders 表）
  const legacyDb = new DatabaseSync(dbPath)
  const legacyOwner = crypto.fingerprint('owner:wx-legacy')
  legacyDb.exec(`
    CREATE TABLE config (id INTEGER PRIMARY KEY, identity TEXT NOT NULL);
    CREATE TABLE sessions (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE archives (owner TEXT PRIMARY KEY, payload BLOB NOT NULL);
    CREATE TABLE originals (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, doc TEXT, digest TEXT NOT NULL,
      ext TEXT NOT NULL, size INTEGER NOT NULL, expires INTEGER, ready INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner, doc)
    );
  `)
  legacyDb.prepare('INSERT INTO config VALUES(1, ?)').run(crypto.fingerprint('config:test'))
  legacyDb.prepare('INSERT INTO archives VALUES(?, ?)').run(legacyOwner, crypto.seal('archive:' + legacyOwner, '{"revision":2,"visits":[],"docs":[]}'))
  legacyDb.close()

  const repo = repository({ database: dbPath, key, namespace: 'test', storage: diskStorage(join(dir, 'obj')) })
  t.after(() => repo.close())
  const inviter = repo.session('wx-ref', 'sk-ref').account
  const code = repo.account(inviter).inviteCode

  // 老账号带邀请码登录不会被绑定为被邀请人，且直接查 account 也能自动补齐 accounts 行
  repo.session('wx-legacy', 'sk-legacy', code)
  assert.equal(repo.account(legacyOwner).invitePending, false)
  assert.match(repo.account(legacyOwner).inviteCode, /^[A-HJ-NP-Z2-9]{8}$/)

  // 开通会员后备份，恢复快照应包含会员期但不包含 sessions
  const order = repo.createOrder(legacyOwner, 0)
  repo.fulfill({
    Event: 'xpay_goods_deliver_notify', OpenId: 'wx-legacy', OutTradeNo: order.id, Env: 0,
    GoodsInfo: { ProductId: order.product, Quantity: 1, OrigPrice: order.price, ActualPrice: order.price }
  })
  const uploaded = new Map()
  const name = await backupToOSS(dbPath, key, { put: async (k, v) => uploaded.set(k, v) })
  const restored = join(dir, 'restored.sqlite')
  fs.writeFileSync(restored, crypto.open('backup:v1', uploaded.get(name)))
  const checkDb = new DatabaseSync(restored)
  try {
    assert.equal(checkDb.prepare('SELECT count(*) AS n FROM sessions').get().n, 0)
    assert.equal(checkDb.prepare('SELECT count(*) AS n FROM orders WHERE paid IS NOT NULL').get().n, 1)
    assert.ok(checkDb.prepare('SELECT member_until FROM accounts WHERE owner=?').get(legacyOwner).member_until > Date.now())
  } finally { checkDb.close() }
})
