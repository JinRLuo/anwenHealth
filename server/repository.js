const { DatabaseSync } = require('node:sqlite')
const { randomBytes } = require('node:crypto')
const { createArchive } = require('../miniprogram/services/archive')
const { maxFile, fileTooLarge, storageFullFor } = require('../miniprogram/services/storage-limits')
const { plan, day, quotaFor } = require('../miniprogram/services/plans')
const { check, ClientError } = require('./errors')
const { vault } = require('./storage')

const hour = 3600000
const token = () => randomBytes(32).toString('hex')
// 邀请码去掉易混淆的 0/O、1/I，8 位约 1.1 万亿种组合。
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const inviteCode = () => [...randomBytes(8)].map(b => alphabet[b & 31]).join('')
const invitePattern = /^[A-HJ-NP-Z2-9]{8}$/

function inspect(bytes) {
  const header = bytes.subarray(0, 8).toString('hex')
  if (header.length === 16) {
    if (header.startsWith('255044462d')) return 'pdf'
    if (header.startsWith('ffd8ff')) return 'jpg'
    if (header === '89504e470d0a1a0a') return 'png'
  }
  throw new ClientError(400, '仅支持 PDF、JPG 和 PNG 原件。')
}

function repository({ database, key, storage, namespace }) {
  const crypto = vault(key)
  const db = new DatabaseSync(database)
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS archives (owner TEXT PRIMARY KEY, payload BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS originals (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, doc TEXT, digest TEXT NOT NULL,
      ext TEXT NOT NULL, size INTEGER NOT NULL, expires INTEGER, ready INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner, doc)
    );
    CREATE INDEX IF NOT EXISTS expiry ON originals(expires);
    CREATE TABLE IF NOT EXISTS accounts (
      owner TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
      member_until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS referrals (
      invitee TEXT PRIMARY KEY, inviter TEXT NOT NULL, created INTEGER NOT NULL,
      rewarded INTEGER, reward TEXT
    );
    CREATE INDEX IF NOT EXISTS referrer ON referrals(inviter);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, product TEXT NOT NULL, price INTEGER NOT NULL,
      env INTEGER NOT NULL, created INTEGER NOT NULL, paid INTEGER, paid_price INTEGER, trade TEXT
    );
    CREATE INDEX IF NOT EXISTS order_owner ON orders(owner);
  `)
  // 旧库的会话表没有 session_key 列，按需补齐。
  if (!db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'secret')) {
    db.exec('ALTER TABLE sessions ADD COLUMN secret BLOB')
  }
  // Changing a key, storage backend or WeChat app must not silently create empty accounts.
  const identity = crypto.fingerprint('config:' + namespace)
  db.prepare('INSERT OR IGNORE INTO config VALUES(1, ?)').run(identity)
  if (db.prepare('SELECT identity FROM config WHERE id=1').get().identity !== identity) {
    db.close()
    throw new Error('档案密钥、存储或小程序配置不匹配')
  }

  // session_key 只用于虚拟支付签名，加密保存在会话里，不返回客户端。
  function session(openid, sessionKey = '', invite = '') {
    const owner = crypto.fingerprint('owner:' + openid)
    const value = token()
    const hash = crypto.fingerprint('session:' + value)
    const secret = sessionKey ? crypto.seal('session-key:' + hash, Buffer.from(sessionKey)) : null
    transaction(() => {
      enroll(owner, invite)
      db.prepare('INSERT INTO sessions(hash, owner, expires, secret) VALUES(?, ?, ?, ?)')
        .run(hash, owner, Date.now() + 2 * hour, secret)
    })
    return { token: value, account: owner }
  }

  // 首次登录时建档。只有没有任何档案和原件的新账号才能绑定邀请人。
  function enroll(owner, invite = '') {
    if (db.prepare('SELECT 1 FROM accounts WHERE owner=?').get(owner)) return
    const fresh = !db.prepare('SELECT 1 FROM archives WHERE owner=?').get(owner) &&
      !db.prepare('SELECT 1 FROM originals WHERE owner=? LIMIT 1').get(owner)
    let code
    for (;;) {
      code = inviteCode()
      if (db.prepare('INSERT OR IGNORE INTO accounts(owner, code, created) VALUES(?, ?, ?)').run(owner, code, Date.now()).changes) break
      if (db.prepare('SELECT 1 FROM accounts WHERE owner=?').get(owner)) return
    }
    const normalized = typeof invite === 'string' ? invite.trim().toUpperCase() : ''
    if (!fresh || !invitePattern.test(normalized)) return
    const inviter = db.prepare('SELECT owner FROM accounts WHERE code=?').get(normalized)
    if (inviter && inviter.owner !== owner) {
      db.prepare('INSERT OR IGNORE INTO referrals(invitee, inviter, created) VALUES(?, ?, ?)').run(owner, inviter.owner, Date.now())
    }
  }

  function credentials(header) {
    const value = /^Bearer ([a-f0-9]{64})$/.exec(header || '')
    const hash = value && crypto.fingerprint('session:' + value[1])
    const row = hash && db.prepare('SELECT owner, secret FROM sessions WHERE hash=? AND expires>?').get(hash, Date.now())
    check(row, '请重新登录。', 401)
    const sessionKey = row.secret ? crypto.open('session-key:' + hash, row.secret).toString() : ''
    return { owner: row.owner, sessionKey }
  }

  // 当前空间、会员和邀请进度。offer 是下一次购买对应的道具（首年或续费）。
  function account(owner, now = Date.now()) {
    let row = db.prepare('SELECT code, member_until FROM accounts WHERE owner=?').get(owner)
    if (!row) {
      enroll(owner)
      row = db.prepare('SELECT code, member_until FROM accounts WHERE owner=?').get(owner)
    }
    const counts = db.prepare(`SELECT coalesce(sum(reward='space'),0) AS space,
      coalesce(sum(rewarded IS NOT NULL),0) AS done, coalesce(sum(rewarded IS NULL),0) AS pending
      FROM referrals WHERE inviter=?`).get(owner)
    const ref = db.prepare('SELECT rewarded FROM referrals WHERE invitee=?').get(owner)
    const invited = Boolean(ref && ref.rewarded)
    const invitePending = Boolean(ref && !ref.rewarded)
    const member = row.member_until > now
    const paid = Boolean(db.prepare('SELECT 1 FROM orders WHERE owner=? AND paid IS NOT NULL').get(owner))
    const offer = paid ? plan.products.renew : plan.products.first
    return {
      quota: quotaFor({ member, spaceInvites: counts.space, invited }),
      member, memberUntil: row.member_until, inviteCode: row.code, invited, invitePending,
      invites: { done: counts.done, pending: counts.pending, space: counts.space },
      offer: { id: offer.id, price: offer.price, label: offer.label }
    }
  }

  // 被邀请人第一次保存原件后才给邀请人记奖励，每位被邀请人只记一次。
  // 无论邀请人是否为会员，达到上限前均累计永久免费空间（会员到期后保留）。
  function reward(invitee, now = Date.now()) {
    const referral = db.prepare('SELECT inviter FROM referrals WHERE invitee=? AND rewarded IS NULL').get(invitee)
    if (!referral) return
    const { invites } = account(referral.inviter, now)
    const kind = invites.space < plan.maxInvites ? 'space' : 'none'
    db.prepare('UPDATE referrals SET rewarded=?, reward=? WHERE invitee=?').run(now, kind, invitee)
  }

  function createOrder(owner, env) {
    return transaction(() => {
      const { offer } = account(owner)
      const id = 'AW' + Date.now().toString(36) + randomBytes(6).toString('hex')
      db.prepare('INSERT INTO orders(id, owner, product, price, env, created) VALUES(?, ?, ?, ?, ?, ?)')
        .run(id, owner, offer.id, offer.price, env, Date.now())
      return { id, product: offer.id, price: offer.price }
    })
  }

  // 处理虚拟支付发货推送。微信会重复推送，同一订单只延长一次会员期。
  function fulfill(message) {
    const { OutTradeNo, OpenId, Env, GoodsInfo, WeChatPayInfo } = message || {}
    return transaction(() => {
      const order = typeof OutTradeNo === 'string' && db.prepare('SELECT * FROM orders WHERE id=?').get(OutTradeNo)
      check(order, '订单不存在。', 404)
      check(typeof OpenId === 'string' && crypto.fingerprint('owner:' + OpenId) === order.owner, '订单用户不符。', 409)
      const goods = GoodsInfo || {}
      check(Number(Env) === order.env && goods.ProductId === order.product &&
        Number(goods.Quantity ?? 1) === 1 &&
        (goods.OrigPrice === undefined || Number(goods.OrigPrice) === order.price), '订单内容不符。', 409)
      if (order.paid) return { duplicate: true }
      const now = Date.now()
      enroll(order.owner)
      const { member_until: current } = db.prepare('SELECT member_until FROM accounts WHERE owner=?').get(order.owner)
      const until = Math.max(now, current) + plan.memberDays * day
      db.prepare('UPDATE accounts SET member_until=? WHERE owner=?').run(until, order.owner)
      const price = Number.isSafeInteger(goods.ActualPrice) ? goods.ActualPrice : null
      const payInfo = WeChatPayInfo || {}
      const trade = typeof payInfo.TransactionId === 'string' && payInfo.TransactionId
        ? payInfo.TransactionId
        : (typeof payInfo.MchOrderNo === 'string' && payInfo.MchOrderNo ? payInfo.MchOrderNo : null)
      db.prepare('UPDATE orders SET paid=?, paid_price=?, trade=? WHERE id=?').run(now, price, trade, order.id)
      return { duplicate: false, memberUntil: until }
    })
  }

  function authorize(header) {
    const value = /^Bearer ([a-f0-9]{64})$/.exec(header || '')
    const row = value && db.prepare('SELECT owner FROM sessions WHERE hash=? AND expires>?')
      .get(crypto.fingerprint('session:' + value[1]), Date.now())
    check(row, '请重新登录。', 401)
    return row.owner
  }

  function snapshot(owner) {
    const row = db.prepare('SELECT payload FROM archives WHERE owner=?').get(owner)
    return row ? JSON.parse(crypto.open('archive:' + owner, row.payload).toString())
      : { revision: 1, visits: [], docs: [] }
  }

  function usage(owner) {
    return db.prepare('SELECT coalesce(sum(size),0) AS bytes, count(*) AS count FROM originals WHERE owner=?').get(owner)
  }

  async function stage(owner, bytes) {
    // Upload limits must not prevent reading an original saved under an older limit.
    check(bytes.length <= maxFile, fileTooLarge, 413)
    const ext = inspect(bytes)
    const size = bytes.length
    const ticket = token()
    const digest = crypto.fingerprint(Buffer.concat([Buffer.from(owner + ':'), bytes]))
    // Reserve the bytes before PUT, including simultaneous uploads from other devices.
    transaction(() => {
      const quota = usage(owner)
      const limit = account(owner).quota
      check(quota.bytes + size <= limit, storageFullFor(limit), 413)
      check(quota.count < 5000, '档案数量已达上限，请清理后重试。', 413)
      db.prepare('INSERT INTO originals(id,owner,digest,ext,size,expires) VALUES(?,?,?,?,?,?)')
        .run(ticket, owner, digest, ext, size, Date.now() + hour)
    })
    await storage.put(ticket, crypto.seal(owner + ':' + ticket, bytes))
    db.prepare('UPDATE originals SET ready=1 WHERE id=?').run(ticket)
    return { ticket, ext, size }
  }

  async function original(owner, id, imageOnly) {
    const doc = snapshot(owner).docs.find(d => d.id === id && d.status !== 'trash')
    check(doc, '未找到资料。', 404)
    check(!imageOnly || doc.ext !== 'pdf', '目前仅支持图片识别。', 422)
    const row = db.prepare('SELECT id FROM originals WHERE owner=? AND doc=?').get(owner, id)
    check(row, '无法读取原件。', 404)
    const bytes = crypto.open(owner + ':' + row.id, await storage.get(row.id))
    check(bytes.length === doc.size && inspect(bytes) === doc.ext, '原件校验失败。', 500)
    return { bytes, ext: doc.ext }
  }

  function change(owner, { revision, action, input }) {
    let state = snapshot(owner)
    check(revision === state.revision, '档案已更新，请返回首页刷新后重试。', 409)
    const commit = next => { state = { ...next, revision: state.revision + 1 } }
    const archive = createArchive({
      load: () => state, commit,
      purge(doc) {
        const result = db.prepare('UPDATE originals SET doc=NULL,expires=0 WHERE owner=? AND doc=?').run(owner, doc.id)
        check(result.changes === 1, '未找到原件。')
        commit({ ...state, docs: state.docs.filter(item => item.id !== doc.id) })
      }
    })

    function attach({ ticket, name = '', source, visitId = '' }) {
      check(typeof ticket === 'string' && typeof name === 'string' && name.length <= 255)
      check(['微信聊天', '拍照', '相册'].includes(source) && typeof visitId === 'string')
      const file = db.prepare('SELECT * FROM originals WHERE id=? AND owner=? AND ready=1 AND expires>?')
        .get(ticket, owner, Date.now())
      check(file, '上传已过期，请重新选择原件。')
      check(file.size <= maxFile, fileTooLarge, 413)
      const prior = db.prepare('SELECT doc FROM originals WHERE owner=? AND digest=? AND doc IS NOT NULL')
        .get(owner, file.digest)
      if (prior) {
        db.prepare('UPDATE originals SET expires=0 WHERE id=?').run(ticket)
        return { doc: state.docs.find(d => d.id === prior.doc), duplicate: true }
      }
      const doc = archive.newDocument({ ext: file.ext, size: file.size, name, source, visitId })
      db.prepare('UPDATE originals SET doc=?, expires=NULL WHERE id=?').run(doc.id, ticket)
      commit({ ...state, docs: [doc, ...state.docs] })
      reward(owner)
      return { doc, duplicate: false }
    }

    function migrate({ visits, docs }) {
      check(state.revision === 1, '云端已有档案，无法覆盖。', 409)
      check(Array.isArray(visits) && Array.isArray(docs) && visits.length + docs.length <= 2000)
      const ids = new Map()
      for (const visit of visits.slice().reverse()) {
        check(/^v[1-9]\d*$/.test(visit.id) && !ids.has(visit.id))
        const saved = archive.saveVisit({ ...visit, id: '' })
        ids.set(visit.id, saved.id)
        preserveTimes(state.visits[0], visit)
      }
      for (const old of docs.slice().reverse()) {
        const visitId = old.visitId ? ids.get(old.visitId) : ''
        check(visitId !== undefined, '旧档案的就诊关联无效。')
        const { doc, duplicate } = attach({ ...old, visitId })
        check(!duplicate && old.ext === doc.ext && old.size === doc.size, '旧档案原件重复或校验失败。')
        const status = old.status === 'trash' ? old.previousStatus : old.status
        archive.saveDoc({ ...old, id: doc.id, status, visitId })
        if (old.status === 'trash') archive.removeDoc(doc.id)
        preserveTimes(state.docs[0], old)
      }
    }

    let result
    switch (action) {
      case 'saveVisit': result = archive.saveVisit(input); break
      case 'removeVisit': archive.removeVisit(input); break
      case 'importFile': result = attach(input); break
      case 'saveDoc': result = archive.saveDoc(input); break
      case 'bindDocs': archive.bindDocs(input.visitId, input.ids); break
      case 'removeDoc': result = archive.removeDoc(input); break
      case 'restoreDoc': result = archive.restoreDoc(input); break
      case 'purgeDoc': archive.purgeDoc(input); break
      case 'migrate': migrate(input); break
      default: throw new ClientError(400, '不支持的操作。')
    }
    const payload = JSON.stringify(state)
    check(Buffer.byteLength(payload) <= 4 * 1024 ** 2, '档案记录过多。', 413)
    db.prepare('INSERT OR REPLACE INTO archives VALUES(?,?)').run(owner, crypto.seal('archive:' + owner, payload))
    return { state, result }
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const response = work()
      db.exec('COMMIT')
      return response
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function mutate(owner, body) {
    try {
      return transaction(() => change(owner, body))
    } catch (error) {
      if (error instanceof ClientError || error.code) throw error
      // Only expose known domain validation messages.
      throw new ClientError(400, error.name === 'ArchiveError' ? error.message : '资料格式有误。')
    }
  }

  async function collect() {
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now())
    db.prepare('DELETE FROM orders WHERE paid IS NULL AND created<=?').run(Date.now() - 30 * day)
    const expired = db.prepare('SELECT id FROM originals WHERE expires<=? ORDER BY expires LIMIT 100').all(Date.now())
    for (const { id } of expired) {
      try {
        await storage.delete(id)
        db.prepare('DELETE FROM originals WHERE id=? AND doc IS NULL').run(id)
      } catch (_) {
        console.warn('原件清理失败，稍后重试')
      }
    }
  }

  return {
    session, authorize, credentials, snapshot, usage, account, stage, original, mutate,
    createOrder, fulfill, collect, close: () => db.close()
  }
}

function preserveTimes(target, prior) {
  for (const field of ['createdAt', 'updatedAt', 'deletedAt']) {
    if (field in target && Number.isSafeInteger(prior[field]) && prior[field] > 0) target[field] = prior[field]
  }
}

module.exports = { repository, maxFile }
