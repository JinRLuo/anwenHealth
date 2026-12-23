const { createServer } = require('node:http')
const { maxFile, fileTooLarge } = require('../miniprogram/services/storage-limits')
const { recognize } = require('./ocr')
const { check, ClientError } = require('./errors')
const { virtualPayment, wechatPush } = require('./payment')

// 返回 openid 和 session_key。session_key 只在服务端用于虚拟支付签名。
function wechatLogin(appid, secret) {
  return async code => {
    const params = new URLSearchParams({ appid, secret, js_code: code, grant_type: 'authorization_code' })
    const response = await fetch('https://api.weixin.qq.com/sns/jscode2session?' + params, {
      signal: AbortSignal.timeout(8000), redirect: 'error'
    })
    const result = await response.json()
    check(response.ok && !result.errcode && typeof result.openid === 'string' && result.openid,
      '微信登录未成功，请重试。', 401)
    return { openid: result.openid, sessionKey: typeof result.session_key === 'string' ? result.session_key : '' }
  }
}

async function read(req, limit, message = '请求过大。') {
  const chunks = []
  let count = 0
  check(!(Number(req.headers['content-length']) > limit), message, 413)
  for await (const chunk of req) {
    count += chunk.length
    check(count <= limit, message, 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function json(req, limit) {
  check(/^application\/json(?:;|$)/i.test(req.headers['content-type']), '仅接受 JSON。', 415)
  const raw = await read(req, limit)
  try {
    const value = JSON.parse(raw.toString())
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch (_) {}
  throw new ClientError(400, '无效的 JSON。')
}

async function multipart(req) {
  const type = req.headers['content-type']
  check(/^multipart\/form-data;/i.test(type), '请上传原件。', 415)
  const bytes = await read(req, maxFile + 65536, fileTooLarge)
  let form
  try {
    form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData()
  } catch (_) { throw new ClientError(400, '无法读取上传文件。') }
  const file = form.get('file')
  check(file instanceof File && [...form.keys()].length === 1, '每次仅能上传一份资料。')
  return Buffer.from(await file.arrayBuffer())
}

function send(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function listener(handler, concurrency) {
  let active = 0
  return createServer({ requestTimeout: 120000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (active >= concurrency) return send(res, { error: '服务繁忙，请稍后重试。' }, 429)
    active++
    try {
      await handler(req, res)
    } catch (error) {
      if (res.destroyed) return
      if (error instanceof ClientError) send(res, { error: error.message }, error.status)
      else send(res, { error: '服务暂时不可用，请保留原件后重试。' }, 503)
    } finally { active-- }
  })
}

function servers(repo, login, ocr = recognize, { payment = virtualPayment(), push = wechatPush() } = {}) {
  let recognizing = false
  let downloads = 0
  async function sendOriginal(req, res, docId) {
    const owner = repo.authorize(req.headers.authorization)
    // Bound in-memory file responses on the shared ECS, including slow readers.
    check(downloads < 2, '正在读取其他原件，请稍后重试。', 429)
    downloads++
    res.once('close', () => { downloads-- })
    const { bytes, ext } = await repo.original(owner, docId)
    res.writeHead(200, {
      'Content-Type': { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png' }[ext],
      'Content-Length': bytes.length,
      'Content-Disposition': 'attachment; filename="original.' + ext + '"'
    })
    return res.end(bytes)
  }

  const upload = listener(async (req, res) => {
    const download = /^GET \/v1\/original\/(d[1-9]\d*)$/.exec(req.method + ' ' + req.url)
    if (download) return sendOriginal(req, res, download[1])
    check(req.url === '/v1/upload' && req.method === 'POST', '接口不存在。', 404)
    const owner = repo.authorize(req.headers.authorization)
    send(res, await repo.stage(owner, await multipart(req)), 201)
  }, 4)

  const api = listener(async (req, res) => {
    const route = req.method + ' ' + req.url
    if (route === 'POST /v1/login') {
      const { code, invite = '' } = await json(req, 1024)
      check(typeof code === 'string' && code.length > 0 && code.length <= 256)
      check(typeof invite === 'string' && invite.length <= 16)
      const identity = await login(code)
      const { openid, sessionKey } = typeof identity === 'string' ? { openid: identity } : identity
      return send(res, repo.session(openid, sessionKey, invite))
    }
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/v1/wechat/notify') return notify(req, res, url)
    check(req.url !== '/v1/upload', '接口不存在。', 404)
    const owner = repo.authorize(req.headers.authorization)
    const account = () => ({ ...repo.account(owner), purchasable: payment.enabled })
    if (route === 'GET /v1/archive') {
      return send(res, { ...repo.snapshot(owner), storageBytes: repo.usage(owner).bytes, account: account() })
    }
    if (route === 'GET /v1/account') return send(res, { ...account(), storageBytes: repo.usage(owner).bytes })
    if (route === 'POST /v1/membership/order') {
      check(payment.enabled, '会员购买暂未开放。', 503)
      const { sessionKey } = repo.credentials(req.headers.authorization)
      const order = repo.createOrder(owner, payment.env)
      return send(res, { order: order.id, ...payment.sign(order, sessionKey) })
    }
    if (route === 'POST /v1/archive') {
      const body = await json(req, 4 * 1024 ** 2)
      const response = repo.mutate(owner, body)
      return send(res, { ...response, account: account() })
    }
    const download = /^GET \/v1\/original\/(d[1-9]\d*)$/.exec(route)
    if (download) return sendOriginal(req, res, download[1])
    const job = /^POST \/v1\/ocr\/(d[1-9]\d*)(\?provider=qwen)?$/.exec(route)
    if (job) {
      // 旧版核对页没有告知用户图片会发送至百炼，不能替旧版切换处理方。
      check(job[2], '请更新小程序后再使用云端识别。', 400)
      check(!recognizing, '识别繁忙，请稍后重试。', 429)
      recognizing = true
      const controller = new AbortController()
      res.on('close', () => controller.abort())
      try {
        const { bytes } = await repo.original(owner, job[1])
        if (!res.destroyed) send(res, await ocr(bytes, controller.signal))
      } finally { recognizing = false }
      return
    }
    throw new ClientError(404, '接口不存在。')
  }, 16)

  // 微信服务器调用的消息推送入口，不使用登录会话，只认 Token 签名。
  async function notify(req, res, url) {
    check(req.method === 'GET' || req.method === 'POST', '接口不存在。', 404)
    const raw = req.method === 'POST' ? await read(req, 64 * 1024) : Buffer.alloc(0)
    const message = push.read(req.method, Object.fromEntries(url.searchParams), raw)
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end(message.echostr)
    }
    if (message.Event === 'xpay_goods_deliver_notify') {
      try {
        repo.fulfill(message)
      } catch (error) {
        // 返回非 0 让微信稍后重试，日志不记录 openid 和订单号。
        console.warn('会员发货失败：' + (error instanceof ClientError ? error.message : '内部错误'))
        return send(res, { ErrCode: 1, ErrMsg: 'deliver failed' })
      }
    }
    return send(res, { ErrCode: 0, ErrMsg: 'success' })
  }
  return { api, upload }
}

module.exports = { servers, wechatLogin }
