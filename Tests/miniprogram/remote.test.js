const { test } = require('node:test')
const assert = require('node:assert/strict')
const { remoteStore, saveInvite, inviteKey } = require('../../miniprogram/services/remote')

function setup(t, snapshot = { revision: 2, visits: [], docs: [{ id: 'd1', status: 'todo', size: 16 }] }) {
  global.wx = {
    login({ success }) { success({ code: 'test-code' }) },
    request({ url, success }) {
      const data = url.endsWith('/login')
        ? { token: 'test-token', account: 'test-account' }
        : snapshot
      success({ statusCode: 200, data })
    }
  }
  t.after(() => { delete global.wx })
  return remoteStore()
}

test('上传前检查真实大小和剩余空间，待整理及最近删除均计入，正好达到上限可上传', async t => {
  const unit = 1024 ** 2
  const docs = Array.from({ length: 49 }, (_, i) => ({ status: i === 0 ? 'trash' : 'todo', size: 10 * unit }))
  const client = setup(t, { revision: 2, visits: [], docs })
  await client.refresh()
  assert.equal(client.storageBytes(), 490 * unit)
  const files = require('../../miniprogram/services/local-files')
  let size = 10 * unit + 1
  t.mock.method(files, 'inspect', () => ({ ext: 'jpg', size }))
  wx.uploadFile = t.mock.fn(({ success }) => success({ statusCode: 201, data: { ticket: 'ok', ext: 'jpg', size } }))
  const upload = () => client.importFile({ path: 'wxfile://tmp/test.jpg' })
  await assert.rejects(upload(), /10 MB/)
  size--
  docs.push({ status: 'ok', size: 1 })
  await assert.rejects(upload(), /500 MB/)
  assert.equal(wx.uploadFile.mock.callCount(), 0)
  docs.pop()
  wx.request = ({ success }) => success({ statusCode: 200, data: { state: { revision: 3, docs, visits: [] }, result: {} } })
  await upload()
  assert.equal(wx.uploadFile.mock.callCount(), 1)
})

test('整批迁移在首份上传前检查单份和总大小，显示服务端统计的暂存空间', async t => {
  const client = setup(t, { revision: 1, visits: [], docs: [], storageBytes: 2048 })
  const files = require('../../miniprogram/services/local-files')
  const docs = [{ size: 1024 }, { size: 10 * 1024 ** 2 + 1 }]
  t.mock.method(files, 'load', () => ({ docs, visits: [] }))
  wx.uploadFile = t.mock.fn()
  await client.refresh()
  assert.equal(client.storageBytes(), 2048)
  await assert.rejects(client.migrate(() => {}), /10 MB/)
  docs.splice(0, docs.length, ...Array(51).fill({ size: 10 * 1024 ** 2 }))
  await assert.rejects(client.migrate(() => {}), /500 MB/)
  assert.equal(wx.uploadFile.mock.callCount(), 0)
})

test('每份 PDF 只请求一次，网络失败、空结果或取消时不返回字段', async t => {
  const client = setup(t, { revision: 2, visits: [], docs: [{ id: 'd2', status: 'todo', ext: 'pdf' }] })
  await client.refresh()
  let payload
  wx.request = t.mock.fn(({ url, success, fail }) => {
    assert.ok(url.endsWith('/v1/ocr/d2?provider=qwen'))
    if (!payload) return fail({})
    success({ statusCode: 200, data: payload })
  })
  await assert.rejects(client.recognize('d2'), /网络/)
  payload = { text: '', fields: { title: '报告' } }
  await assert.rejects(client.recognize('d2'), /未识别到文字/)
  payload.text = '报告原文'
  const job = {}
  const pending = client.recognize('d2', job)
  job.cancelled = true
  await assert.rejects(pending, /停止/)
  await assert.rejects(client.recognize('d2', job), /停止/)
  assert.equal(wx.request.mock.callCount(), 3)
  assert.equal(client.getDoc('d2').title, undefined)
})

test('微信拦截请求时明确指出合法域名类别，修正后可直接重新读取', async t => {
  const client = setup(t)
  const original = wx.request
  const refused = ({ fail }) => fail({ errMsg: 'request:fail url not in domain list, private-detail' })
  wx.request = refused
  await assert.rejects(client.refresh(), error =>
    error.message.includes('request 合法域名') && !error.message.includes('private-detail'))
  wx.request = original
  await client.refresh()
  assert.equal(client.getDoc('d1').id, 'd1')
  wx.downloadFile = refused
  await assert.rejects(client.download({ id: 'd1' }), /downloadFile 合法域名/)
  const files = require('../../miniprogram/services/local-files')
  t.mock.method(files, 'inspect', () => ({ ext: 'jpg', size: 16 }))
  wx.uploadFile = refused
  await assert.rejects(client.importFile({ path: 'wxfile://tmp/test.jpg' }), /uploadFile 合法域名/)
})

test('区分微信登录、超时、TLS 和一般网络失败，不回显原始错误', async t => {
  const client = setup(t)
  const login = wx.login
  wx.login = ({ fail }) => fail({ errMsg: 'login:fail private-detail' })
  await assert.rejects(client.refresh(), /微信登录失败/)
  wx.login = login
  for (const [reason, message] of [['timeout', /超时/], ['ssl hand shake error', /安全连接/], ['unknown', /网络/]]) {
    wx.request = ({ fail }) => fail({ errMsg: 'request:fail ' + reason + ' private-detail' })
    await assert.rejects(client.refresh(), error => message.test(error.message) && !error.message.includes('private-detail'))
  }
})

test('动态配额、邀请码随登录上报及会员虚拟支付购买与状态轮询', async t => {
  const unit = 1024 ** 2
  const storage = new Map()
  let memberUntil = 0
  let accountCalls = 0
  let loginBodies = []
  global.wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, val) => storage.set(key, val),
    removeStorageSync: key => storage.delete(key),
    login({ success }) { success({ code: 'wx-code' }) },
    request({ url, method, data, success }) {
      if (url.endsWith('/v1/login')) {
        loginBodies.push(data)
        return success({ statusCode: 200, data: { token: 't1', account: 'a1' } })
      }
      if (url.endsWith('/v1/archive') && method === 'GET') {
        return success({
          statusCode: 200,
          data: {
            revision: 2, visits: [], docs: [{ status: 'ok', size: 600 * unit }],
            account: {
              quota: 700 * unit, member: false, memberUntil, inviteCode: 'ABCD2345',
              invited: true, invitePending: false, invites: { done: 0, pending: 0, space: 0, months: 0 },
              offer: { id: 'anwen_vip_year_first', price: 3000, label: '首年' }, purchasable: true
            }
          }
        })
      }
      if (url.endsWith('/v1/account')) {
        accountCalls++
        if (accountCalls >= 2) memberUntil = Date.now() + 365 * 86400000
        return success({
          statusCode: 200,
          data: {
            quota: memberUntil ? 20 * 1024 * unit : 700 * unit,
            member: memberUntil > 0, memberUntil, inviteCode: 'ABCD2345',
            invited: true, invitePending: false, invites: { done: 0, pending: 0, space: 0, months: 0 },
            offer: { id: memberUntil ? 'anwen_vip_year' : 'anwen_vip_year_first', price: memberUntil ? 4800 : 3000, label: memberUntil ? '续费' : '首年' },
            purchasable: true, storageBytes: 600 * unit
          }
        })
      }
      if (url.endsWith('/v1/membership/order')) {
        return success({
          statusCode: 200,
          data: { order: 'AW1', mode: 'short_series_goods', signData: '{}', paySig: 'ps', signature: 'sig' }
        })
      }
      success({ statusCode: 200, data: { state: { revision: 3, visits: [], docs: [{ status: 'ok', size: 600 * unit }] }, result: {} } })
    },
    requestVirtualPayment({ mode, signData, paySig, signature, success }) {
      assert.equal(mode, 'short_series_goods')
      assert.equal(signData, '{}')
      assert.equal(paySig, 'ps')
      assert.equal(signature, 'sig')
      success({})
    }
  }
  t.after(() => { delete global.wx })

  assert.equal(saveInvite('bad!'), false)
  assert.equal(saveInvite('abcd2345'), true)
  assert.equal(storage.get(inviteKey), 'ABCD2345')

  const client = remoteStore()
  await client.refresh()
  assert.deepEqual(loginBodies[0], { code: 'wx-code', invite: 'ABCD2345' })
  assert.equal(storage.has(inviteKey), false)

  // 700 MB 额度下已用 600 MB 仍允许继续上传
  const files = require('../../miniprogram/services/local-files')
  t.mock.method(files, 'inspect', () => ({ ext: 'jpg', size: 5 * unit }))
  wx.uploadFile = t.mock.fn(({ success }) => success({ statusCode: 201, data: { ticket: 'ok', ext: 'jpg', size: 5 * unit } }))
  await client.importFile({ path: 'wxfile://tmp/test.jpg' })
  assert.equal(wx.uploadFile.mock.callCount(), 1)

  // 发起购买后轮询至会员生效
  const updated = await client.purchase()
  assert.equal(updated.member, true)
  assert.equal(updated.quota, 20 * 1024 * unit)

  // 用户取消支付返回 CANCEL 错误码
  wx.requestVirtualPayment = ({ fail }) => fail({ errCode: -2, errMsg: 'requestVirtualPayment:fail cancel' })
  await assert.rejects(client.purchase(), { code: 'CANCEL' })
})

test('后台识别仅在服务声明支持时入队，轮询不重复提交原件，原文过期仍能核对字段', async t => {
  const client = setup(t)
  const files = require('../../miniprogram/services/local-files')
  t.mock.method(files, 'inspect', () => ({ ext: 'jpg', size: 32 }))
  const paths = []
  const taskId = 'b'.repeat(64)
  wx.uploadFile = ({ success }) => success({ statusCode: 201, data: { ext: 'jpg', size: 32, ticket: 'upload' } })
  wx.request = ({ url, method, data, success }) => {
    const path = url.split('/v1/')[1]
    paths.push(method + ' ' + path)
    const ok = data => success({ statusCode: 200, data })
    if (path === 'login') return ok({ token: 'session', account: 'owner', asyncOcr: true })
    if (path === 'archive' && method === 'GET') return ok({ revision: 2, docs: [], visits: [] })
    if (path === 'archive') {
      assert.equal(data.input.autoOcr, 'qwen')
      const doc = { id: 'd3', status: 'todo', ocrTask: taskId }
      return ok({ state: { revision: 3, docs: [doc], visits: [] }, result: { doc, ocrTask: taskId } })
    }
    if (method === 'DELETE') return ok({ ok: true })
    return ok({ phase: 'done', text: '', fields: { title: '示例报告', visitId: 'v2' } })
  }
  await client.refresh()
  assert.equal(client.supportsBackgroundOcr(), true)
  const result = await client.importFile({ path: 'wxfile://tmp/test', source: '相册', autoOcr: true })
  assert.equal(result.ocrTask, taskId)
  assert.deepEqual(await client.recognize('d3', { taskId }), { text: '', fields: { title: '示例报告' } })
  await client.cancelOcr('d3', taskId)
  assert.equal(client.getDoc('d3').ocrTask, undefined)
  assert.deepEqual(paths.slice(3), ['GET ocr/d3?task=' + taskId, 'DELETE ocr/d3?task=' + taskId])
})

test('同版本复用内存档案并更新空间，有后台识别时仍刷新整份草稿', async t => {
  const client = setup(t)
  const headers = []
  const snapshot = { revision: 3, visits: [], docs: [{ id: 'd1', title: '旧标题', status: 'todo' }] }
  wx.request = ({ url, header, success }) => {
    if (url.endsWith('/login')) return success({ statusCode: 200, data: { token: 'x', account: 'a', conditionalArchive: true } })
    headers.push(header['X-Anwen-Revision'])
    const data = headers.length === 2
      ? { revision: 3, unchanged: true, storageBytes: 42, account: { member: true } }
      : structuredClone(snapshot)
    success({ statusCode: 200, data })
  }
  await client.refresh()
  await client.refresh()
  assert.equal(client.getDoc('d1').title, '旧标题')
  assert.equal(client.storageBytes(), 42)
  assert.equal(client.account().member, true)
  snapshot.revision++
  snapshot.docs[0].ocrTask = 'x'
  await client.refresh()
  delete snapshot.docs[0].ocrTask
  snapshot.docs[0].title = '识别完成'
  await client.refresh()
  assert.deepEqual(headers, [undefined, '3', '3', undefined])
  assert.equal(client.getDoc('d1').title, '识别完成')
})
