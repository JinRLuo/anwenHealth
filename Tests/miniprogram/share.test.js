const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pages } = require('../../miniprogram/app.json')
const store = require('../../miniprogram/services/store')

const root = path.resolve(__dirname, '../../miniprogram')
const definitions = new Map()
let app
global.App = def => { app = def }
global.getApp = () => app
require('../../miniprogram/app')
for (const route of pages) {
  global.Page = def => definitions.set(route, def)
  require(path.join(root, route))
}

const title = '健康档案管家｜按就诊时间整理病历和报告'
const context = {
  options: { id: 'd12', visitId: 'v9' },
  data: { query: '测试医院', doc: { title: '病理报告' }, imagePath: 'wxfile://private.jpg' }
}

test('任何页面的转发菜单和「我的」分享按钮都只发送固定首页卡片', () => {
  const card = { title, path: '/pages/home/index', imageUrl: '/assets/share-card.jpg' }
  assert.ok(pages.includes(card.path.slice(1)))
  assert.ok(fs.existsSync(path.join(root, card.imageUrl)))
  for (const [route, page] of definitions) {
    assert.deepEqual(page.onShareAppMessage.call({ ...context, route }, { from: 'menu' }), card, route)
  }
  const button = { from: 'button', target: { dataset: context.options } }
  assert.deepEqual(definitions.get('pages/me/index').onShareAppMessage.call(context, button), card)
})

test('只有首页能分享到朋友圈，封面固定且不沿用当前参数', () => {
  const expected = { title, query: '', imageUrl: '/assets/share-icon.jpg' }
  assert.ok(fs.existsSync(path.join(root, expected.imageUrl)))
  for (const [route, page] of definitions) {
    if (route === 'pages/home/index') assert.deepEqual(page.onShareTimeline.call(context), expected)
    else assert.equal(page.onShareTimeline, undefined, route)
  }
})

test('朋友圈单页预览不读档案，正常进入小程序后恢复首页', t => {
  const docs = t.mock.method(store, 'listDocs', () => [{ status: 'todo' }])
  const visits = t.mock.method(store, 'listVisits', () => [])
  const home = definitions.get('pages/home/index')
  const page = { data: { ...home.data }, setData(patch) { Object.assign(this.data, patch) } }
  app.onShow({ scene: 1154 })
  home.onShow.call(page)
  assert.equal(page.data.timelinePreview, true)
  assert.equal(docs.mock.callCount(), 0)
  assert.equal(visits.mock.callCount(), 0)

  app.onShow({ scene: 1155 })
  home.onShow.call(page)
  assert.equal(page.data.timelinePreview, false)
  assert.equal(page.data.pending, 1)
})

test('云空间页主动点邀请按钮时附带公开邀请码，朋友圈单页预览不写入邀请码', t => {
  const space = definitions.get('pages/space/index')
  const inviteBtn = { from: 'button', target: { dataset: { invite: '1' } } }
  const origAccount = store.account
  store.account = () => ({ inviteCode: 'WXYZ2345' })
  t.after(() => { store.account = origAccount })
  const invited = space.onShareAppMessage.call(context, inviteBtn)
  assert.equal(invited.path, '/pages/home/index?invite=WXYZ2345')
  assert.match(invited.title, /200 MB/)

  const storage = new Map()
  global.wx = { setStorageSync: (k, v) => storage.set(k, v) }
  t.after(() => { delete global.wx })
  app.onShow({ scene: 1154, query: { invite: 'WXYZ2345' } })
  assert.equal(storage.size, 0)
  app.onShow({ scene: 1007, query: { invite: 'wxyz2345' } })
  assert.equal(storage.get('anwen-invite-v1'), 'WXYZ2345')
})
