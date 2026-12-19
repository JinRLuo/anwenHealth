const test = require('node:test')
const assert = require('node:assert/strict')
const { fakeFiles, userDir, source } = require('./fake-files')
const store = require('../../miniprogram/services/store')
const app = { globalData: {} }

const pages = new Map()
global.getApp = () => app
global.getCurrentPages = () => stack
const stack = []
function mount(name, options = {}) {
  if (!pages.has(name)) {
    global.Page = definition => pages.set(name, definition)
    require('../../miniprogram/pages/' + name + '/index')
  }
  const def = pages.get(name)
  const page = {
    ...def, data: structuredClone(def.data), route: 'pages/' + name + '/index', options,
    setData(patch) {
      for (const [key, value] of Object.entries(patch)) {
        const keys = key.split('.')
        const leaf = keys.pop()
        keys.reduce((obj, k) => obj[k], this.data)[leaf] = value
      }
    }
  }
  stack.push(page)
  if (page.onLoad) page.onLoad(options)
  if (page.onShow) page.onShow()
  return page
}
const event = (dataset, value) => ({ currentTarget: { dataset }, detail: { value } })

test('页面联调 · 新建跨月住院、聊天补录、人工核对、按日找回、改挂与恢复', async t => {
  const fs = fakeFiles()
  global.wx = {
    env: { USER_DATA_PATH: userDir }, getFileSystemManager: () => fs,
    setNavigationBarTitle() {}, showToast() {}, pageScrollTo() {},
    showModal: ({ success, content }) => { assert.ok(success, content); success({ confirm: true }) },
    chooseMessageFile: ({ success }) => success({ tempFiles: [{ ...source, type: 'file' }] }),
    openDocument: t.mock.fn(({ success }) => success()),
    navigateTo: t.mock.fn(), redirectTo: t.mock.fn(), navigateBack: t.mock.fn()
  }
  const home = mount('home')
  assert.equal(home.data.recent.length, 0)
  const edit = mount('visit-edit')
  edit.kind(event({ value: '住院' }))
  const info = { org: '测试医院', dept: '消化内科', start: '2026-11-26', end: '2026-12-02' }
  for (const [field, value] of Object.entries(info)) edit.update(event({ field }, value))
  edit.save()
  const v = store.listVisits()[0]
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/visit/index?id=' + v.id)
  const stay = mount('visit', { id: v.id })
  stay.attach()
  assert.equal(wx.navigateTo.mock.calls[0].arguments[0].url, '/pages/import/index?visitId=' + v.id)
  const intake = mount('import', { visitId: v.id })
  intake.agree(event({}, ['yes']))
  await intake.choose()
  await intake.save(event({ action: 'review' }))
  stay.onShow()
  assert.equal(stay.data.total, 0)
  assert.equal(stay.data.pending, 1)
  const id = store.listDocs()[0].id
  const review = mount('review', { id })
  assert.equal(review.data.form.visitId, v.id)
  review.update({ title: '病理检查报告', org: info.org, dept: '病理科', type: '检查', date: '2026-12-04' })
  assert.equal(review.data.mismatch, true)
  review.confirm(event({}, ['confirmed']))
  review.finish()
  const detail = mount('document', { id })
  detail.original()
  const file = wx.openDocument.mock.calls[0].arguments[0]
  assert.equal(file.filePath, store.pathFor(store.getDoc(id)))
  assert.equal(file.showMenu, false)
  stay.onShow()
  assert.equal(stay.data.rows[0].note, '出院后出具')
  home.onShow()
  assert.match(home.data.recent[0].summary, /1 份/)
  const archive = mount('archive')
  archive.choosePeriod(event({}, '2026-12-01'))
  assert.deepEqual(archive.data.rows.map(row => row.id), [v.id])
  archive.choosePeriod(event({}, '2026-12-04'))
  assert.equal(archive.data.total, 0)
  const modify = mount('review', { id })
  modify.selectVisit(event({}, 0))
  modify.confirm(event({}, ['confirmed']))
  modify.finish()
  stay.onShow()
  assert.equal(stay.data.total, 0)
  const bind = mount('bind', { visitId: v.id })
  bind.toggle(event({ index: 0 }))
  bind.save()
  stay.onShow()
  assert.equal(stay.data.rows[0].id, id)
  detail.remove()
  stay.onShow()
  assert.equal(stay.data.total, 0)
  const me = mount('me')
  assert.equal(me.data.trash, 1)
  const trash = mount('queue', { mode: 'trash' })
  trash.restore(event({ id }))
  stay.onShow()
  assert.equal(stay.data.total, 1)
  assert.equal(trash.data.rows.length, 0)
})
