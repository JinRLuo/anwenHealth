const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { randomBytes, createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { servers, wechatLogin } = require('../../server/http')
const { virtualPayment, wechatPush } = require('../../server/payment')
const { repository } = require('../../server/repository')
const { fakeFiles, source, userDir, pdf } = require('../miniprogram/fake-files')
const { origins, remoteStore } = require('../../miniprogram/services/remote')

async function start(t, extras) {
  const objects = new Map()
  const repo = repository({
    key: randomBytes(32), database: ':memory:', namespace: 'test',
    storage: { put: (id, data) => objects.set(id, data), get: id => objects.get(id), delete: id => objects.delete(id) }
  })
  const { api, upload } = servers(repo, async code => ({ openid: 'wx:' + code, sessionKey: 'sk:' + code }), async bytes => {
    if (bytes.equals(pdf)) {
      return {
        text: 'PDF 首页\nPDF 末页', fields: { type: '检验', dept: '内科', examName: '血常规' }
      }
    }
    assert.deepEqual(bytes, image)
    return {
      text: '示例医院\n病理检查报告\n科室：病理科\n项目：胃黏膜活检',
      fields: { org: '示例医院', type: '检查', examName: '胃黏膜活检' }
    }
  }, extras)
  const urls = {}
  t.after(() => {
    api.close()
    upload.close()
    repo.close()
    delete global.wx
  })
  for (const [name, listener] of Object.entries({ api, upload })) {
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    urls[name] = 'http://127.0.0.1:' + listener.address().port
  }
  const fs = fakeFiles()
  const requests = []
  const image = readFileSync(join(__dirname, '../../miniprogram/assets/share-icon.jpg'))
  fs.entries.set('wxfile://tmp/photo', image)
  const transport = kind => options => {
    const url = new URL(options.url)
    const server = Object.keys(origins).find(k => origins[k] === url.origin)
    const controller = new AbortController()
    const headers = { ...options.header }
    const method = options.method || (kind === 'uploadFile' ? 'POST' : 'GET')
    let body
    if (kind === 'uploadFile') {
      assert.equal(headers['Content-Type'], undefined)
      body = new FormData()
      body.append(options.name, new Blob([fs.entries.get(options.filePath)]), 'original')
    } else if (options.data) {
      body = JSON.stringify(options.data)
      assert.equal(headers['Content-Type'], 'application/json')
    }
    const path = url.pathname + url.search
    requests.push({ server, kind, path, body })
    fetch(urls[server] + path, { method, headers, body, signal: controller.signal }).then(async res => {
      const statusCode = res.status
      if (kind === 'downloadFile') {
        const tempFilePath = 'wxfile://tmp/download'
        fs.entries.set(tempFilePath, Buffer.from(await res.arrayBuffer()))
        return options.success({ statusCode, tempFilePath })
      }
      options.success({ statusCode, data: kind === 'uploadFile' ? await res.text() : await res.json() })
    }).catch(options.fail)
    return { abort: () => controller.abort() }
  }
  const settings = new Map()
  global.wx = {
    login: ({ success }) => success({ code: 'test' }),
    getStorageSync: key => settings.get(key) || '', setStorageSync: (key, value) => settings.set(key, value),
    env: { USER_DATA_PATH: userDir }, getFileSystemManager: () => fs,
    uploadFile: transport('uploadFile'), request: transport('request'), downloadFile: transport('downloadFile')
  }
  return { urls, requests, fs }
}

test('上传接口只计算文件内容，正好 10 MB 可上传，多 1 字节返回 413 且不占空间', async t => {
  const { urls } = await start(t)
  const login = await fetch(urls.api + '/v1/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'test' })
  })
  const headers = { Authorization: 'Bearer ' + (await login.json()).token }
  const limit = 10 * 1024 ** 2
  async function upload(size) {
    const body = new FormData()
    body.append('file', new Blob([pdf, Buffer.alloc(size - pdf.length)]), 'test.pdf')
    return fetch(urls.upload + '/v1/upload', { method: 'POST', headers, body })
  }
  const over = await upload(limit + 1)
  assert.equal(over.status, 413)
  assert.match((await over.json()).error, /10 MB/)
  const exact = await upload(limit)
  assert.equal(exact.status, 201)
  assert.equal((await exact.json()).size, limit)
  const archive = await fetch(urls.api + '/v1/archive', { headers })
  assert.equal((await archive.json()).storageBytes, limit)
})

test('旧版客户端未展示百炼识别提示，服务端不读取原件或调用模型', async t => {
  const repo = { authorize: () => 'owner', original: t.mock.fn() }
  const ocr = t.mock.fn()
  const { api } = servers(repo, null, ocr)
  t.after(() => api.close())
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const url = 'http://127.0.0.1:' + api.address().port + '/v1/ocr/d1'
  const response = await fetch(url, { method: 'POST' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /更新小程序/)
  assert.equal(repo.original.mock.callCount(), 0)
  assert.equal(ocr.mock.callCount(), 0)
})

test('两端口联调，拒绝错误入口和未授权访问。微信端只向应用服上传，云端可换机读取', async t => {
  const { urls, fs, requests } = await start(t)
  assert.equal((await fetch(urls.api + '/v1/upload', { method: 'POST' })).status, 404)
  assert.equal((await fetch(urls.upload + '/v1/archive')).status, 404)
  assert.equal((await fetch(urls.api + '/v1/archive')).status, 401)
  assert.equal((await fetch(urls.api + '/v1/ocr/d1?provider=qwen', { method: 'POST' })).status, 401)
  assert.equal((await fetch(urls.upload + '/v1/upload', { method: 'POST' })).status, 401)
  const client = remoteStore()
  await client.refresh()
  const visit = await client.saveVisit({ kind: '门诊', org: '虚构医院', dept: '样本科', start: '2026-01-01' })
  const { doc } = await client.importFile({ ...source, visitId: visit.id })
  assert.equal(doc.status, 'todo')
  assert.equal(doc.visitId, visit.id)
  assert.ok((await client.importFile(source)).duplicate)
  const photo = await client.importFile({ source: '拍照', path: 'wxfile://tmp/photo' })
  assert.equal(requests.some(r => r.path.includes('/ocr/')), false)
  assert.deepEqual(await client.recognize(doc.id), {
    text: 'PDF 首页\nPDF 末页', fields: { type: '检验', dept: '内科', examName: '血常规' }
  })
  assert.deepEqual(requests.filter(r => r.path.includes('/ocr/')).map(r => r.path),
    ['/v1/ocr/' + doc.id + '?provider=qwen'])
  const result = await client.recognize(photo.doc.id, {})
  assert.equal(result.text, '示例医院\n病理检查报告\n科室：病理科\n项目：胃黏膜活检')
  // 全文中包含科室和标题，模型没有给出的字段不得在本机补出。
  assert.deepEqual(result.fields, { org: '示例医院', type: '检查', examName: '胃黏膜活检' })
  const second = remoteStore()
  await second.refresh()
  assert.deepEqual(second.getDoc(doc.id), doc)
  const path = await second.download(doc)
  assert.deepEqual(fs.entries.get(path), pdf)
  await second.removeDoc(doc.id)
  await assert.rejects(client.saveDoc({ id: doc.id, title: '冲突' }), /已更新/)
  await client.refresh()
  assert.equal(client.getDoc(doc.id), null)
  assert.equal(client.trashDocs().length, 1)
  for (const req of requests) {
    if (req.kind === 'uploadFile') {
      assert.equal(req.server, 'upload')
      assert.deepEqual([...req.body.keys()], ['file'])
    } else if (req.kind === 'downloadFile') {
      assert.equal(req.server, 'upload')
    } else {
      assert.equal(req.server, 'api')
      assert.doesNotMatch(req.body || '', /wxfile:|%PDF-|base64|data:image|识别全文/)
    }
  }
  assert.equal(requests.filter(r => r.kind === 'uploadFile').length, 3)
})

test('云端自动关联只提交一次归档，同院同日的后续报告复用门诊，换机可见', async t => {
  const { requests, fs } = await start(t)
  const client = remoteStore()
  await client.refresh()
  const photo = { source: '拍照', path: 'wxfile://tmp/photo' }
  const { doc } = await client.importFile(photo)
  const { fields } = await client.recognize(doc.id, {})
  const form = { ...fields, date: '2026-01-02', dept: '内科', title: '检查报告', visitMode: 'auto' }
  await client.saveDoc({ ...form, id: doc.id, status: 'todo' })
  assert.deepEqual(client.listVisits(), [])
  const first = requests.length
  const saved = await client.saveDoc({ ...form, id: doc.id, status: 'ok' })
  assert.deepEqual(requests.slice(first).map(r => JSON.parse(r.body).action), ['saveDoc'])
  const visit = client.getVisit(saved.visitId)
  assert.equal(visit.start, form.date)
  assert.equal(visit.kind, '门诊')
  assert.equal(saved.visitMode, undefined)
  fs.entries.set(photo.path, Buffer.concat([fs.entries.get(photo.path), Buffer.from('2')]))
  const second = await client.importFile(photo)
  await client.saveDoc({ ...form, id: second.doc.id, title: '第二份报告', status: 'ok' })
  const another = remoteStore()
  await another.refresh()
  assert.deepEqual(another.listVisits(), [visit])
  assert.deepEqual(another.listDocs().map(d => d.visitId), [visit.id, visit.id])
})

test('朋友圈预览不联网，正常启动自动登录，旧档案只迁移，新图片自动识别并保存草稿，失败不降级到本机', async t => {
  const { requests, fs } = await start(t)
  const store = require('../../miniprogram/services/store')
  const old = await store.importFile(source)
  const path = store.pathFor(old.doc)
  let app, home
  global.App = def => { app = def }
  global.Page = def => { home = def }
  global.getApp = () => app
  t.after(() => { delete global.App; delete global.Page; delete global.getApp })
  require('../../miniprogram/app')
  app.onLaunch()
  require('../../miniprogram/pages/home/index')
  home.setData = patch => Object.assign(home.data, patch)
  app.onShow({ scene: 1154 })
  home.onShow()
  assert.equal(home.data.timelinePreview, true)
  assert.equal(requests.length, 0)
  app.onShow({ scene: 1001 })
  await home.onShow()
  assert.equal(home.data.cloud, true)
  assert.equal(requests.filter(r => r.path === '/v1/login').length, 1)
  assert.equal(home.onShareAppMessage().imageUrl, '/assets/share-icon.jpg')
  assert.equal(home.data.cloudStep, 'legacy')
  assert.equal(requests.filter(r => r.kind === 'uploadFile').length, 0)
  wx.showToast = () => {}
  await home.migrate()
  assert.equal(home.data.pending, 1)
  assert.equal(requests.some(r => r.path.includes('/ocr/')), false)
  assert.deepEqual(fs.entries.get(path), pdf)
  wx.navigateTo = t.mock.fn()
  wx.redirectTo = t.mock.fn()
  wx.chooseMedia = ({ sourceType, success }) => {
    assert.deepEqual(sourceType, ['album'])
    success({ tempFiles: [{ tempFilePath: 'wxfile://tmp/photo', fileType: 'image' }] })
  }
  const tap = { currentTarget: { dataset: { source: 'album' } } }
  home.add(tap)
  home.add(tap)
  assert.equal(wx.navigateTo.mock.callCount(), 1)
  const url = wx.navigateTo.mock.calls[0].arguments[0].url
  assert.equal(url, '/pages/import/index?source=album')
  let picker
  global.Page = def => { picker = def }
  require('../../miniprogram/pages/import/index')
  picker.setData = patch => Object.assign(picker.data, patch)
  picker.onLoad(Object.fromEntries(new URLSearchParams(url.split('?')[1])))
  const first = requests.length
  await picker.onReady()
  assert.deepEqual(requests.slice(first).map(r => [r.server, r.kind, r.path]), [
    ['upload', 'uploadFile', '/v1/upload'], ['api', 'request', '/v1/archive']
  ])
  const photo = store.listDocs().find(doc => doc.ext === 'jpg')
  assert.equal(photo.status, 'todo')
  const target = wx.redirectTo.mock.calls[0].arguments[0].url
  assert.equal(target, '/pages/review/index?id=' + photo.id + '&auto=1')
  let review
  global.Page = def => { review = def }
  require('../../miniprogram/pages/review/index')
  review.setData = patch => {
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith('form.')) review.data.form[key.slice(5)] = value
      else review.data[key] = value
    }
  }
  await review.onLoad(Object.fromEntries(new URLSearchParams(target.split('?')[1])))
  assert.equal(review.data.form.examName, '胃黏膜活检')
  assert.equal(review.data.autoCount, 3)
  assert.match(review.data.recognizedText, /科室：病理科/)
  const saved = store.getDoc(photo.id)
  assert.equal(saved.status, 'todo')
  assert.equal(saved.visitMode, 'auto')
  assert.equal(saved.examName, '胃黏膜活检')
  assert.deepEqual(saved.autoKeys, ['type', 'org', 'examName'])
  assert.equal(requests.filter(r => r.path.startsWith('/v1/ocr/')).length, 1)
  assert.doesNotMatch(JSON.stringify(saved), /科室：病理科/)
  const other = remoteStore()
  await other.refresh()
  assert.deepEqual(other.getDoc(photo.id), saved)
  await home.onShow()
  assert.equal(home.data.pending, 2)
  assert.equal(home.data.cloudStep, '')
  const before = new Map(fs.entries)
  wx.request = options => options.fail({})
  await assert.rejects(store.saveVisit({}), /网络/)
  assert.deepEqual(fs.entries, before)
  await home.onShow()
  assert.equal(home.data.cloudStep, 'error')
})

test('图片和多页 PDF 混合上传自动识别，跳过重复项，换机保留就诊和项目名', async t => {
  const { requests } = await start(t)
  const store = require('../../miniprogram/services/store')
  store.useServer()
  await store.refresh()
  const visit = await store.saveVisit({ kind: '门诊', org: '医院', dept: '内科', start: '2025-01-02' })
  const photo = { type: 'image', path: 'wxfile://tmp/photo', name: '图.jpg' }
  wx.chooseMessageFile = ({ success }) => success({ tempFiles: [photo, { ...source, type: 'file' }, photo] })
  let picker
  global.Page = def => { picker = def }
  t.after(() => { delete global.Page })
  delete require.cache[require.resolve('../../miniprogram/pages/import/index')]
  require('../../miniprogram/pages/import/index')
  picker.setData = patch => Object.assign(picker.data, patch)
  picker.onLoad({ source: 'chat', visitId: visit.id })
  await picker.onReady()
  assert.equal(picker.data.phase, 'complete')
  assert.equal(picker.data.saved, 2)
  const calls = requests.filter(r => r.path.startsWith('/v1/ocr/'))
  assert.equal(calls.length, 2)
  assert.equal(new Set(calls.map(r => r.path)).size, 2)
  assert.ok(calls.every(r => r.path.endsWith('?provider=qwen')))
  const other = remoteStore()
  await other.refresh()
  assert.equal(other.listDocs().length, 2)
  assert.ok(other.listDocs().every(d => d.status === 'todo' && d.visitId === visit.id))
  assert.equal(other.listDocs().find(d => d.ext === 'jpg').examName, '胃黏膜活检')
  const report = other.listDocs().find(d => d.ext === 'pdf')
  assert.deepEqual(report.autoKeys, ['type', 'dept', 'examName'])
  assert.equal(report.examName, '血常规')
  assert.equal(report.org, '')
  assert.doesNotMatch(JSON.stringify(other.listDocs()), /科室：病理科|PDF 首页|PDF 末页/)
})

test('登录仅认可微信服务端的身份，session_key 保留在服务端不传回客户端', async t => {
  const stub = t.mock.method(global, 'fetch', async url => {
    assert.equal(new URL(url).searchParams.get('js_code'), 'test')
    return Response.json({ openid: 'example', session_key: 'sensitive' })
  })
  const login = wechatLogin('app', 'secret')
  assert.deepEqual(await login('test'), { openid: 'example', sessionKey: 'sensitive' })
  stub.mock.mockImplementation(async () => Response.json({ errcode: 40029 }))
  await assert.rejects(login('bad'), /登录/)
})

test('HTTP 联调：邀请注册、虚拟支付下单与微信发货推送闭环，登录响应不泄露 session_key', async t => {
  const pushToken = 'verify-token'
  const { urls } = await start(t, {
    payment: virtualPayment({ offerId: '1450000123', appKey: 'xpay-key', env: 1 }),
    push: wechatPush({ token: pushToken })
  })
  const post = (path, body, token) => fetch(urls.api + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body)
  })
  const get = (path, token) => fetch(urls.api + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {}
  })

  // 微信推送 URL 校验
  const ts = '1700000001', nonce = 'abc'
  const sig = createHash('sha1').update([pushToken, ts, nonce].sort().join('')).digest('hex')
  const echo = await get(`/v1/wechat/notify?signature=${sig}&timestamp=${ts}&nonce=${nonce}&echostr=ok123`)
  assert.equal(echo.status, 200)
  assert.equal(await echo.text(), 'ok123')
  assert.equal((await get(`/v1/wechat/notify?signature=bad&timestamp=${ts}&nonce=${nonce}&echostr=ok`)).status, 401)

  // 登录响应不含 sessionKey
  const loginA = await (await post('/v1/login', { code: 'alice' })).json()
  assert.equal(loginA.sessionKey, undefined)
  assert.equal(loginA.session_key, undefined)
  const accA = await (await get('/v1/account', loginA.token)).json()
  assert.equal(accA.purchasable, true)
  assert.equal(accA.member, false)

  // 下单并模拟微信发货推送
  const orderRes = await (await post('/v1/membership/order', {}, loginA.token)).json()
  assert.equal(orderRes.mode, 'short_series_goods')
  const signData = JSON.parse(orderRes.signData)
  assert.equal(signData.productId, 'anwen_vip_year_first')
  assert.equal(signData.goodsPrice, 3000)

  const deliver = await post(`/v1/wechat/notify?signature=${sig}&timestamp=${ts}&nonce=${nonce}`, {
    MsgType: 'event', Event: 'xpay_goods_deliver_notify',
    OpenId: 'wx:alice', OutTradeNo: orderRes.order, Env: 1,
    GoodsInfo: { ProductId: 'anwen_vip_year_first', Quantity: 1, OrigPrice: 3000, ActualPrice: 3000 },
    WeChatPayInfo: { MchOrderNo: 'mch1', TransactionId: 'tx1' }
  })
  assert.deepEqual(await deliver.json(), { ErrCode: 0, ErrMsg: 'success' })
  const accAfter = await (await get('/v1/account', loginA.token)).json()
  assert.equal(accAfter.member, true)
  assert.equal(accAfter.quota, 20 * 1024 ** 3)
  assert.equal(accAfter.offer.price, 4800)
})
