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
  await edit.save()
  const v = store.listVisits()[0]
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/visit/index?id=' + v.id)
  const stay = mount('visit', { id: v.id })
  stay.attach()
  assert.equal(wx.navigateTo.mock.calls[0].arguments[0].url, '/pages/import/index?visitId=' + v.id)
  const intake = mount('import', { visitId: v.id })
  await intake.choose(event({ source: 'chat' }))
  stay.onShow()
  assert.equal(stay.data.total, 0)
  assert.equal(stay.data.pending, 1)
  const id = store.listDocs()[0].id
  const review = mount('review', { id })
  assert.equal(review.data.form.visitId, v.id)
  review.update({ title: '病理检查报告', org: info.org, dept: '病理科', type: '检查', date: '2026-12-04' })
  assert.equal(review.data.mismatch, true)
  await review.finish()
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
  await modify.finish()
  stay.onShow()
  assert.equal(stay.data.total, 0)
  const bind = mount('bind', { visitId: v.id })
  bind.toggle(event({ index: 0 }))
  await bind.save()
  stay.onShow()
  assert.equal(stay.data.rows[0].id, id)
  detail.remove()
  stay.onShow()
  assert.equal(stay.data.total, 0)
  const me = mount('me')
  assert.equal(me.data.trash, 1)
  const trash = mount('queue', { mode: 'trash' })
  await trash.restore(event({ id }))
  stay.onShow()
  assert.equal(stay.data.total, 1)
  assert.equal(trash.data.rows.length, 0)
})

test('页面联调 · 新建体检并关联标签与备注，时间线按标签筛选，编辑移除标签后自动更新', async t => {
  const fs = fakeFiles()
  global.wx = {
    env: { USER_DATA_PATH: userDir }, getFileSystemManager: () => fs,
    setNavigationBarTitle() {}, showToast() {}, pageScrollTo() {},
    showModal: ({ success }) => success({ confirm: true }),
    chooseMessageFile: ({ success }) => success({ tempFiles: [{ ...source, type: 'file' }] }),
    navigateTo: t.mock.fn(), redirectTo: t.mock.fn(), navigateBack: t.mock.fn()
  }
  const edit = mount('visit-edit')
  assert.deepEqual(edit.data.tagOptions, [])
  edit.kind(event({ value: '体检' }))
  edit.update(event({ field: 'org' }, '慈铭体检'))
  edit.update(event({ field: 'start' }, '2026-12-10'))
  edit.inputTag(event({}, '年度体检'))
  edit.addTag()
  edit.inputTag(event({}, ' 甲状腺 '))
  edit.update(event({ field: 'note' }, '注意空腹\n明年复查'))
  await edit.save()
  const saved = store.listVisits()[0]
  assert.equal(saved.kind, '体检')
  assert.equal(saved.dept, '')
  assert.deepEqual(saved.tags, ['年度体检', '甲状腺'])
  assert.equal(saved.note, '注意空腹\n明年复查')
  const detail = mount('visit', { id: saved.id })
  assert.deepEqual(detail.data.visit.tags, ['年度体检', '甲状腺'])
  assert.equal(detail.data.visit.note, '注意空腹\n明年复查')
  const archive = mount('archive')
  archive.chooseTag(event({ tag: '甲状腺' }))
  assert.deepEqual(archive.data.rows.map(r => r.id), [saved.id])
  const second = mount('visit-edit')
  assert.deepEqual(second.data.tagOptions.map(item => item.name), ['年度体检', '甲状腺'])
  const editAgain = mount('visit-edit', { id: saved.id })
  editAgain.toggleTag(event({ tag: '甲状腺' }))
  await editAgain.save()
  archive.onShow()
  assert.equal(archive.data.tag, '')
  assert.deepEqual(archive.data.tags, ['年度体检'])
})

test('删除就诊时可选择一起删除关联资料或仅删就诊并将资料转为待整理', async t => {
  const fs = fakeFiles()
  const choices = []
  global.wx = {
    env: { USER_DATA_PATH: userDir }, getFileSystemManager: () => fs,
    setNavigationBarTitle() {}, showToast() {}, pageScrollTo() {},
    showModal: ({ success }) => success(choices.shift() || { confirm: true }),
    navigateTo: t.mock.fn(), redirectTo: t.mock.fn(), navigateBack: t.mock.fn(), switchTab: t.mock.fn()
  }
  const v1 = store.saveVisit({ kind: '门诊', org: '示例医院', dept: '内科', start: '2026-12-01' })
  const d1 = (await store.importFile({ path: source.path, name: '报告1.pdf', source: '微信聊天', visitId: v1.id })).doc
  store.saveDoc({ id: d1.id, title: '血常规', type: '检验', org: '示例医院', dept: '内科', date: '2026-12-01', visitId: v1.id, status: 'ok' })

  // 选择「仅删就诊」：就诊删除，关联资料变为待整理
  choices.push({ confirm: true }, { confirm: false, cancel: true })
  const edit1 = mount('visit-edit', { id: v1.id })
  edit1.remove()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(store.getVisit(v1.id), null)
  assert.equal(store.getDoc(d1.id).status, 'todo')
  assert.equal(store.getDoc(d1.id).visitId, '')

  // 选择「一起删除」：就诊删除，关联资料移入最近删除
  const v2 = store.saveVisit({ kind: '体检', org: '安和体检', dept: '', start: '2026-12-05' })
  store.saveDoc({ id: d1.id, title: '体检报告', type: '检查', org: '安和体检', dept: '体检部', date: '2026-12-05', visitId: v2.id, status: 'ok' })
  choices.push({ confirm: true }, { confirm: true, cancel: false })
  const edit2 = mount('visit-edit', { id: v2.id })
  edit2.remove()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(store.getVisit(v2.id), null)
  assert.equal(store.getDoc(d1.id), null)
  assert.equal(store.trashDocs().length, 1)
  assert.equal(store.trashDocs()[0].visitId, '')
})

test('云端图片资料进入详情页自动加载缩略图并缓存，点击直接打开大图不重复下载', async t => {
  const previewImage = t.mock.fn(({ success }) => success && success())
  global.wx = {
    setNavigationBarTitle() {}, showLoading() {}, hideLoading() {}, showToast() {},
    previewImage, openDocument: t.mock.fn()
  }
  const imgDoc = { id: 'd99', ext: 'jpg', size: 2048, name: '化验单.jpg', source: '相册', status: 'ok', title: '化验单', org: '示例医院', dept: '检验科', type: '检验', date: '2026-12-10', visitId: '' }
  const pdfDoc = { ...imgDoc, id: 'd100', ext: 'pdf', name: '体检.pdf' }
  const previous = { cloud: store.cloud, download: store.download }
  t.after(() => Object.assign(store, previous))
  store.cloud = true
  store.download = t.mock.fn(async doc => '/tmp/cache-' + doc.id + '.' + doc.ext)
  t.mock.method(store, 'getDoc', id => id === imgDoc.id ? imgDoc : id === pdfDoc.id ? pdfDoc : null)
  t.mock.method(store, 'listDocs', () => [imgDoc, pdfDoc])

  const page = mount('document', { id: imgDoc.id })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(page.data.imagePath, '/tmp/cache-d99.jpg')
  assert.equal(page.data.imageLoading, false)
  assert.equal(store.download.mock.callCount(), 1)

  await page.original()
  assert.equal(store.download.mock.callCount(), 1)
  assert.equal(previewImage.mock.callCount(), 1)
  assert.equal(previewImage.mock.calls[0].arguments[0].current, '/tmp/cache-d99.jpg')

  const pdfPage = mount('document', { id: pdfDoc.id })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(pdfPage.data.imagePath, '')
  assert.equal(store.download.mock.callCount(), 1)
})
