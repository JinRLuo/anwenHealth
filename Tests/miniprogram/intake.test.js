const test = require('node:test')
const assert = require('node:assert/strict')
const intake = require('../../miniprogram/services/intake')
const store = require('../../miniprogram/services/store')

const visit = {
  id: 'v1', kind: '住院', start: '2026-11-26', end: '2026-12-02', org: '示例医院', dept: '消化内科'
}
const draft = {
  id: 'd3', name: '样本.png', ext: 'png', title: '', org: '', dept: '', type: '其他',
  status: 'todo', date: '', dateUnknown: false, visitId: ''
}
const chatFile = { type: 'file', path: 'wxfile://tmp/f', size: 1902, name: '样本.PDF', time: 1780123456 }

// A small Page harness exercises the actual handlers. No real files or patient data.
const pages = {}
global.Page = page => { pages[page.choose ? 'import' : 'review'] = page }
require('../../miniprogram/pages/import/index')
require('../../miniprogram/pages/review/index')
delete global.Page

function mount(name, params = {}) {
  const page = {
    ...pages[name], data: structuredClone(pages[name].data),
    setData(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (key.startsWith('form.')) this.data.form[key.slice(5)] = value
        else this.data[key] = value
      }
    }
  }
  page.onLoad(params)
  return page
}

const event = (dataset = {}, value) => ({ currentTarget: { dataset }, detail: { value } })
test.beforeEach(() => {
  global.wx = { setNavigationBarTitle() {}, showToast() {}, showLoading() {}, hideLoading() {} }
  global.getCurrentPages = () => [{ route: 'pages/home/index' }, { route: 'pages/import/index' }]
})
test.afterEach(() => {
  delete global.wx
  delete global.getCurrentPages
})

test('首页选择微信聊天后直接选取并上传一次，保留就诊归属，不使用聊天发送时间', async t => {
  const getVisit = t.mock.method(store, 'getVisit', () => visit)
  const save = t.mock.method(store, 'importFile', async () => ({ doc: draft, duplicate: false }))
  wx.chooseMessageFile = t.mock.fn(options => options.success({ tempFiles: [chatFile] }))
  wx.redirectTo = t.mock.fn()
  const page = mount('import', { source: 'chat', visitId: visit.id })
  assert.equal(getVisit.mock.calls[0].arguments[0], visit.id)
  assert.equal(wx.chooseMessageFile.mock.callCount(), 0)
  await Promise.all([page.onReady(), page.onReady(), page.choose(event({ source: 'chat' }))])
  assert.equal(wx.chooseMessageFile.mock.callCount(), 1)
  const picker = wx.chooseMessageFile.mock.calls[0].arguments[0]
  assert.equal(picker.count, 1)
  assert.equal(picker.type, 'all')
  assert.equal(page.data.file.path, undefined)
  assert.equal(save.mock.callCount(), 1)
  assert.deepEqual(save.mock.calls[0].arguments[0], {
    path: chatFile.path, name: chatFile.name, source: '微信聊天', visitId: visit.id
  })
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/review/index?id=d3')
})

test('拍照和相册选好即上传，跳转失败后不会重复提交', async t => {
  const save = t.mock.method(store, 'importFile', async () => ({ doc: draft, duplicate: false }))
  wx.redirectTo = ({ fail }) => fail()
  for (const [source, label] of [['camera', '拍照'], ['album', '相册']]) {
    const path = 'wxfile://tmp/' + source + '.jpg'
    wx.chooseMedia = ({ sourceType, success }) => {
      assert.deepEqual(sourceType, [source])
      success({ tempFiles: [{ tempFilePath: path, size: 1234 }] })
    }
    const page = mount('import', { source })
    await page.onReady()
    assert.equal(page.data.phase, 'blocked')
    assert.match(page.data.error, /待整理/)
    await page.retry()
    assert.deepEqual(save.mock.calls.at(-1).arguments[0], { path, name: '', source: label, visitId: '' })
  }
  assert.equal(save.mock.callCount(), 2)
})

test('取消选择、无效就诊和离开页面后返回的文件均不会上传', async t => {
  const save = t.mock.method(store, 'importFile', async () => ({ doc: draft }))
  t.mock.method(store, 'getVisit', () => null)
  wx.navigateBack = t.mock.fn()
  wx.chooseMessageFile = t.mock.fn(({ fail }) => fail({ errMsg: 'chooseMessageFile:fail cancel' }))
  const missing = mount('import', { visitId: 'missing', source: 'chat' })
  await missing.onReady()
  await missing.choose(event({ source: 'chat' }))
  assert.equal(missing.data.phase, 'blocked')
  assert.equal(wx.chooseMessageFile.mock.callCount(), 0)
  const home = mount('import', { source: 'chat' })
  await home.onReady()
  assert.equal(wx.navigateBack.mock.callCount(), 1)
  const page = mount('import')
  await page.onReady()
  assert.equal(wx.chooseMessageFile.mock.callCount(), 1)
  await page.choose(event({ source: 'chat' }))
  assert.equal(page.data.phase, 'idle')
  assert.equal(wx.navigateBack.mock.callCount(), 1)
  let finish
  wx.chooseMessageFile = ({ success }) => { finish = success }
  const picking = page.choose(event({ source: 'chat' }))
  page.onUnload()
  finish({ tempFiles: [chatFile] })
  await picking
  assert.equal(save.mock.callCount(), 0)
})

test('拍照和相册仅取原图，聊天支持图片，取消和无关格式不创建记录', async () => {
  for (const source of ['camera', 'album']) {
    wx.chooseMedia = options => {
      assert.deepEqual(options.sourceType, [source])
      assert.deepEqual(options.mediaType, ['image'])
      assert.deepEqual(options.sizeType, ['original'])
      options.success({ tempFiles: [{ fileType: 'image', tempFilePath: 'wxfile://tmp/test.jpg', size: 2048 }] })
    }
    const file = await intake.choose(source)
    assert.equal(file.path, 'wxfile://tmp/test.jpg')
    assert.equal(file.pdf, false)
  }
  wx.chooseMessageFile = options => options.success({ tempFiles: [{ ...chatFile, type: 'image', name: '样本.jpg' }] })
  assert.equal((await intake.choose('chat')).pdf, false)
  wx.chooseMessageFile = options => options.fail({ errMsg: 'chooseMessageFile:fail cancel' })
  assert.equal(await intake.choose('chat'), null)
  wx.chooseMessageFile = options => options.success({ tempFiles: [{ ...chatFile, name: '样本.zip' }] })
  await assert.rejects(intake.choose('chat'), /PDF/)
})

test('上传中断可在原页重试同一文件，重复导入不覆盖归属，已删除时定位最近删除', async t => {
  const page = mount('import', { source: 'chat' })
  wx.chooseMessageFile = t.mock.fn(({ success }) => success({ tempFiles: [chatFile] }))
  const save = t.mock.method(store, 'importFile', async () => { throw new Error('空间不足') })
  wx.redirectTo = t.mock.fn()
  wx.showModal = options => options.success({ confirm: true })
  await page.onReady()
  assert.equal(page.data.error, '空间不足')
  assert.equal(page.data.phase, 'retry')
  assert.equal(wx.redirectTo.mock.callCount(), 0)
  save.mock.mockImplementation(async () => ({ doc: { ...draft, status: 'trash' }, duplicate: true }))
  await Promise.all([page.retry(), page.retry()])
  assert.equal(save.mock.callCount(), 2)
  assert.deepEqual(save.mock.calls[0].arguments[0], save.mock.calls[1].arguments[0])
  assert.equal(wx.chooseMessageFile.mock.callCount(), 1)
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/queue/index?mode=trash')
})

test('文件超限时直接提示重选，服务端返回空间不足时不会重复提交同一份文件', async t => {
  const { limitError, storageFull } = require('../../miniprogram/services/storage-limits')
  const page = mount('import', { source: 'chat' })
  const save = t.mock.method(store, 'importFile', async () => { throw limitError(storageFull) })
  let size = 10 * 1024 ** 2 + 1
  wx.chooseMessageFile = ({ success }) => success({ tempFiles: [{ ...chatFile, size }] })
  await page.onReady()
  assert.match(page.data.error, /10 MB/)
  assert.equal(page.data.phase, 'idle')
  assert.equal(save.mock.callCount(), 0)
  size--
  await page.choose(event({ source: 'chat' }))
  assert.match(page.data.error, /500 MB/)
  assert.equal(page.data.phase, 'idle')
  await page.retry()
  assert.equal(save.mock.callCount(), 1)
})

test('失败后取消重选不会上传旧文件，改选照片只上传新文件，离开后不跳转', async t => {
  const page = mount('import', { source: 'chat' })
  wx.chooseMessageFile = ({ success }) => success({ tempFiles: [chatFile] })
  wx.redirectTo = t.mock.fn()
  const save = t.mock.method(store, 'importFile', async () => { throw new Error('网络中断') })
  await page.onReady()
  wx.chooseMedia = ({ fail }) => fail({ errMsg: 'chooseMedia:fail cancel' })
  await page.choose(event({ source: 'album' }))
  assert.equal(page.data.error, '网络中断')
  assert.equal(save.mock.callCount(), 1)
  wx.chooseMedia = ({ success }) => success({ tempFiles: [{ tempFilePath: 'wxfile://tmp/new.jpg' }] })
  let complete
  save.mock.mockImplementation(() => new Promise(resolve => { complete = resolve }))
  const task = page.choose(event({ source: 'camera' }))
  await page.retry()
  await page.choose(event({ source: 'chat' }))
  assert.equal(save.mock.callCount(), 2)
  assert.equal(save.mock.calls[1].arguments[0].path, 'wxfile://tmp/new.jpg')
  page.onUnload()
  complete({ doc: draft, duplicate: false })
  await task
  assert.equal(wx.redirectTo.mock.callCount(), 0)
})

test('未识别时仍可手动关联，跨院、出院后有提醒', () => {
  const form = { org: visit.org, date: '2026-12-01' }
  const unique = intake.reviewContext(form, [visit])
  assert.equal(unique.candidateId, visit.id)
  assert.equal(unique.visitIndex, 0)
  const two = intake.reviewContext(form, [visit, { ...visit, id: 'v2' }])
  assert.equal(two.multiple, true)
  assert.equal(two.candidateId, '')
  for (const change of [{ org: '另一家医院' }, { date: '2026-12-04' }]) {
    const linked = intake.reviewContext({ ...form, visitId: visit.id, ...change }, [visit])
    assert.equal(linked.mismatch, true)
    assert.equal(intake.visitOptions([visit])[linked.visitIndex], intake.visitLabel(visit))
  }
})

function review(t, doc, visits = [visit]) {
  store.cloud = true
  store.recognize = t.mock.fn()
  t.after(() => { delete store.cloud; delete store.recognize })
  t.mock.method(store, 'getDoc', () => doc)
  t.mock.method(store, 'pathFor', () => '')
  t.mock.method(store, 'listVisits', () => visits)
  return mount('review', { id: doc.id })
}

test('识别直接覆盖手填值与未注明的日期，不自动归档，草稿不含识别全文', async t => {
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const page = review(t, draft)
  const fields = { org: visit.org, title: '识别标题', type: '检查', date: '2026-12-01' }
  store.recognize.mock.mockImplementation(async () => ({ text: '识别样本', fields }))
  page.input(event({ key: 'title' }, '手填标题'))
  page.toggleUnknown(event({ key: 'date' }))
  await page.recognize()
  assert.deepEqual(page.data.autoFields, { title: true, type: true, date: true, org: true })
  assert.equal(page.data.form.type, '检查')
  assert.equal(page.data.typeIndex, intake.docTypes.indexOf('检查'))
  assert.equal(page.data.showText, false)
  assert.equal(page.data.form.title, fields.title)
  assert.equal(page.data.form.date, fields.date)
  assert.equal(page.data.form.dateUnknown, false)
  assert.equal(saved.mock.callCount(), 0)
  assert.equal(page.data.form.org, visit.org)
  page.onHide()
  page.onUnload()
  assert.equal(saved.mock.callCount(), 1)
  const input = saved.mock.calls[0].arguments[0]
  assert.equal(input.status, 'todo')
  assert.equal(input.title, fields.title)
  assert.equal(input.dateUnknown, false)
  assert.deepEqual(input.autoKeys, ['title', 'type', 'date', 'org'])
  assert.ok(!JSON.stringify(input).includes('识别样本'))
})

test('云端 OCR 返回五项后直接选中住院，清除自动值时取消匹配并保留人工修正', async t => {
  const page = review(t, draft)
  const fields = { title: '检验报告单', org: visit.org, dept: visit.dept, type: '检验', date: '2026-12-01' }
  store.recognize.mock.mockImplementation(async () => ({ text: '仅供核对的文字', fields }))
  await page.recognize()
  assert.deepEqual(page.data.form, {
    title: '检验报告单', org: visit.org, dept: visit.dept, type: '检验',
    date: '2026-12-01', dateUnknown: false, visitId: visit.id
  })
  assert.equal(page.data.autoCount, 5)
  assert.equal(page.data.visitMode, 'auto')
  assert.equal(page.data.visitText, intake.visitLabel(visit))
  assert.equal(page.data.candidateId, '')
  assert.equal(page.data.showText, false)
  page.input(event({ key: 'dept' }, '人工修正'))
  assert.equal(page.data.autoCount, 4)
  page.clearAutoFields()
  assert.equal(page.data.autoCount, 0)
  assert.equal(page.data.form.dept, '人工修正')
  assert.equal(page.data.form.type, '其他')
  assert.equal(page.data.form.org, '')
  assert.equal(page.data.form.visitId, '')
  assert.equal(page.data.willCreate, false)
  await page.recognize()
  assert.equal(page.data.form.type, '检验')
  assert.equal(page.data.form.dept, visit.dept)
  assert.equal(page.data.form.visitId, visit.id)
  assert.equal(page.data.autoCount, 5)
})

test('重新识别覆盖旧自动值、手选其他和未注明，拒绝无效值及就诊 ID', async t => {
  const page = review(t, draft)
  page.selectType(event({}, intake.docTypes.indexOf('其他')))
  page.toggleUnknown(event({ key: 'org' }))
  const fields = { type: '检验', org: visit.org, date: '2999-12-31', visitId: visit.id, title: '原始标题', dept: '字'.repeat(101) }
  store.recognize.mock.mockImplementation(async () => ({ text: '样本', fields }))
  await page.recognize()
  fields.title = '新标题'
  await page.recognize()
  assert.deepEqual(page.data.autoFields, { title: true, type: true, org: true })
  assert.equal(page.data.form.title, '新标题')
  assert.equal(page.data.form.type, '检验')
  assert.equal(page.data.form.org, visit.org)
  assert.equal(page.data.form.dept, '')
  assert.equal(page.data.form.visitId, '')
  assert.equal(page.data.form.date, '')
})

test('识别到医院后保留另外四项并自动关联，草稿保留自动模式', async t => {
  const fields = { title: '门诊病历', type: '病历', date: '2026-12-01', org: visit.org, dept: visit.dept }
  const autoKeys = ['title', 'type', 'date', 'dept']
  const page = review(t, { ...draft, ...fields, org: intake.unspecified, autoKeys })
  const saved = t.mock.method(store, 'saveDoc', input => input)
  store.recognize.mock.mockImplementation(async () => ({ text: '示例全文', fields }))
  await page.recognize()
  assert.equal(page.data.showText, false)
  assert.equal(page.data.autoCount, 5)
  assert.equal(page.data.autoFields.org, true)
  assert.equal(page.data.orgMissing, false)
  assert.equal(store.recognize.mock.callCount(), 1)
  assert.deepEqual(page.data.form, { ...fields, dateUnknown: false, visitId: visit.id })
  await page.saveDraft()
  const savedDoc = saved.mock.calls[0].arguments[0]
  assert.equal(savedDoc.org, visit.org)
  assert.equal(savedDoc.visitMode, 'auto')
  assert.equal(savedDoc.visitId, visit.id)
  assert.deepEqual(savedDoc.autoKeys, [...autoKeys, 'org'])
})

test('机构确实缺失时不显示上次建议，缺失或无效的新值不会清空已填字段', async t => {
  const page = review(t, { ...draft, org: intake.unspecified, dept: '上次科室', autoKeys: ['dept'] })
  const fields = { org: visit.org, title: '门诊病历' }
  store.recognize.mock.mockImplementation(async () => ({ text: '样例', fields }))
  await page.recognize()
  assert.equal(page.data.form.org, visit.org)
  delete fields.org
  fields.dept = intake.unspecified
  await page.recognize()
  assert.equal(page.data.orgMissing, true)
  assert.equal(page.data.suggestions.some(item => item.key === 'org'), false)
  assert.equal(page.data.form.org, visit.org)
  assert.equal(page.data.form.dept, '上次科室')
})

test('草稿重新识别覆盖医院、类型、科室和日期，匹配变为新建预览', async t => {
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const create = t.mock.method(store, 'saveVisit', () => {})
  wx.redirectTo = t.mock.fn()
  const page = review(t, {
    ...draft, type: '检查', org: '旧医院', dateUnknown: true, dept: '手填科室', autoKeys: ['type', 'org']
  })
  const fields = { title: '病历', type: '病历', org: visit.org, dept: visit.dept, date: '2026-12-01' }
  store.recognize.mock.mockImplementation(async () => ({ text: '样例', fields }))
  await page.recognize()
  assert.equal(page.data.form.org, visit.org)
  assert.equal(page.data.typeIndex, intake.docTypes.indexOf('病历'))
  assert.equal(page.data.form.dept, visit.dept)
  assert.equal(page.data.form.dateUnknown, false)
  assert.equal(page.data.form.date, '2026-12-01')
  assert.equal(page.data.form.visitId, visit.id)
  fields.date = '2026-11-01'
  await page.recognize()
  assert.equal(page.data.form.date, '2026-11-01')
  assert.equal(page.data.form.visitId, '')
  assert.equal(page.data.willCreate, true)
  assert.match(page.data.visitText, /2026-11-01.*门诊.*示例医院.*消化内科/)
  assert.equal(saved.mock.callCount(), 0)
  await Promise.all([page.finish(), page.finish()])
  assert.equal(saved.mock.callCount(), 1)
  assert.equal(create.mock.callCount(), 0)
  assert.deepEqual(saved.mock.calls[0].arguments[0], {
    id: draft.id, ...page.data.form, visitMode: 'auto', status: 'ok'
  })
})

test('同院同日按科室区分，人工修正实时重算，同科多次不猜测或重复新建', async t => {
  const fields = { org: '示例 医院', date: '2026-12-01', dept: '消化 内科', title: '检查报告' }
  const outpatient = { id: 'v2', start: fields.date, org: visit.org, dept: '眼科', kind: '门诊' }
  const visits = [outpatient, { ...outpatient, id: 'v3' }, visit, { ...outpatient, id: 'v4', dept: '外科' }]
  const page = review(t, draft, visits)
  store.recognize.mock.mockImplementation(async () => ({ text: '报告', fields }))
  await page.recognize()
  assert.equal(page.data.form.visitId, visit.id)
  assert.equal(page.data.mismatch, false)
  page.input(event({ key: 'dept' }, '外科'))
  assert.equal(page.data.form.visitId, 'v4')
  page.input(event({ key: 'dept' }, '眼科'))
  assert.equal(page.data.multiple, true)
  assert.equal(page.data.form.visitId, '')
  assert.equal(page.data.willCreate, false)
  page.input(event({ key: 'org' }, '示例医院（南院）'))
  assert.equal(page.data.willCreate, true)
  page.toggleUnknown(event({ key: 'date' }))
  assert.equal(page.data.willCreate, false)
  assert.equal(page.data.form.visitId, '')
})

test('识别值与已有表单一致也自动关联，改选、暂不关联、恢复自动均可生效', async t => {
  const fields = { org: visit.org, date: visit.end, dept: visit.dept, title: '检查报告' }
  const other = { ...visit, id: 'v2', org: '另一家医院' }
  const page = review(t, { ...draft, ...fields }, [visit, other])
  const saved = t.mock.method(store, 'saveDoc', input => input)
  store.recognize.mock.mockImplementation(async () => ({ text: '报告', fields }))
  await page.recognize()
  assert.equal(page.data.autoCount, 0)
  assert.equal(page.data.form.visitId, visit.id)
  page.selectVisit(event({}, page.data.visitOptions.indexOf(intake.visitLabel(other))))
  fields.dept = '检查名'
  await page.recognize()
  assert.equal(page.data.form.visitId, other.id)
  assert.equal(page.data.mismatch, true)
  page.selectVisit(event({}, 0))
  await page.recognize()
  await page.saveDraft()
  const savedDoc = saved.mock.calls[0].arguments[0]
  assert.equal(savedDoc.visitId, '')
  assert.equal(savedDoc.visitMode, 'manual')
  store.getDoc.mock.mockImplementation(() => ({ ...draft, ...savedDoc }))
  const reopened = mount('review', { id: draft.id })
  await reopened.recognize()
  assert.equal(reopened.data.form.visitId, '')
  assert.equal(reopened.data.willCreate, false)
  reopened.selectVisit(event({}, reopened.data.visitOptions.indexOf('自动匹配或新建')))
  assert.equal(reopened.data.form.visitId, visit.id)
})

test('从就诊导入后识别到其他医院仍保留原归属，自动匹配的草稿重开则可以改挂', async t => {
  const fields = { org: '另一家医院', date: visit.start, dept: visit.dept, title: '病历' }
  const other = { ...visit, id: 'v2', org: fields.org }
  const doc = { ...draft, visitId: visit.id }
  const page = review(t, doc, [visit, other])
  store.recognize.mock.mockImplementation(async () => ({ text: '病历', fields }))
  await page.recognize()
  assert.equal(page.data.form.visitId, visit.id)
  assert.equal(page.data.mismatch, true)
  store.getDoc.mock.mockImplementation(() => ({ ...doc, ...fields, visitMode: 'auto' }))
  const reopened = mount('review', { id: draft.id })
  assert.equal(reopened.data.form.visitId, other.id)
  reopened.selectDate(event({}, '2026-12-03'))
  assert.equal(reopened.data.form.visitId, '')
  assert.equal(reopened.data.willCreate, true)
})

test('无有效结果时保留手填内容、未注明状态和就诊归属', async t => {
  const page = review(t, { ...draft, title: '已有标题', org: '手填医院', type: '病历', dept: '内科', dateUnknown: true, visitId: visit.id })
  const before = { ...page.data.form }
  const fields = { title: '  ', type: '无效类型', date: '2025-02-29', org: '', dept: null, visitId: 'v4', dateUnknown: false }
  store.recognize.mock.mockImplementation(async () => ({ text: '样例', fields }))
  await page.recognize()
  assert.deepEqual(page.data.form, before)
  assert.equal(page.data.suggestions.length, 0)
  assert.equal(page.data.autoCount, 0)
  assert.equal(page.dirty, undefined)
})

test('编辑已归档资料时直接覆盖表单，未保存退出不改动档案', async t => {
  const doc = { ...draft, status: 'ok', title: '旧标题', org: visit.org, typeChosen: true, dept: '旧科室', dateUnknown: true, visitId: visit.id }
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const page = review(t, doc)
  const fields = { type: '病历', org: visit.org, dept: visit.dept, visitId: 'v2' }
  store.recognize.mock.mockImplementation(async () => ({ text: '样例', fields }))
  await page.recognize()
  assert.equal(page.data.form.type, '病历')
  assert.equal(page.data.form.dept, visit.dept)
  assert.equal(page.data.form.title, '旧标题')
  assert.equal(page.data.form.dateUnknown, true)
  assert.equal(page.data.form.visitId, visit.id)
  assert.deepEqual(page.data.autoFields, { type: true, dept: true })
  page.onHide()
  page.onUnload()
  assert.equal(saved.mock.callCount(), 0)
  assert.equal(doc.dept, '旧科室')
})

test('取消或切到后台立即解除识别状态，只有最新未取消的结果能覆盖表单', async t => {
  const page = review(t, draft)
  const jobs = []
  const abort = t.mock.fn()
  store.recognize.mock.mockImplementation((id, job) => new Promise(resolve => {
    assert.equal(id, draft.id)
    job.task = { abort }
    jobs.push({ job, resolve })
  }))
  const first = page.recognize()
  assert.equal(page.data.recognizing, true)
  page.cancelRecognition()
  assert.equal(jobs[0].job.cancelled, true)
  assert.equal(page.data.recognizing, false)
  const retry = page.recognize()
  jobs[0].resolve({ text: '旧结果', fields: {} })
  await first
  assert.equal(page.data.recognizing, true)
  assert.equal(page.data.recognizedText, '')
  page.input(event({ key: 'title' }, '手填标题'))
  jobs[1].resolve({ text: '新结果', fields: { title: '识别标题' } })
  await retry
  assert.equal(page.data.form.title, '识别标题')
  assert.equal(page.data.autoFields.title, true)
  assert.equal(page.data.recognizing, false)
  const last = page.recognize()
  t.mock.method(store, 'saveDoc', input => input)
  page.onHide()
  assert.equal(page.data.recognizing, false)
  jobs[2].resolve({ text: '后台结果', fields: { title: '过期标题' } })
  await last
  assert.equal(page.data.recognizedText, '新结果')
  assert.equal(page.data.form.title, '识别标题')
  assert.equal(page.data.ocrError, '')
  assert.equal(abort.mock.callCount(), 2)
})

test('云端识别超时后恢复按钮，允许再次识别', async t => {
  const page = review(t, draft)
  store.recognize.mock.mockImplementation(async () => { throw new Error('识别文字超时') })
  await page.recognize()
  assert.equal(page.data.recognizing, false)
  assert.match(page.data.ocrError, /超时/)
  store.recognize.mock.mockImplementation(async () => ({ text: '重试成功', fields: {} }))
  await page.recognize()
  assert.equal(page.data.ocrError, '')
  assert.equal(page.data.recognizedText, '重试成功')
  assert.equal(page.data.showText, false)
  assert.equal(page.data.autoCount, 0)
  page.toggleText()
  assert.equal(page.data.showText, true)
})

test('本机未迁移的原件不启动识别，仍可手动填写', async t => {
  const page = review(t, draft)
  store.cloud = false
  await page.recognize()
  assert.equal(store.recognize.mock.callCount(), 0)
  assert.equal(page.data.recognizing, false)
  page.input(event({ key: 'title' }, '手填标题'))
  assert.equal(page.data.form.title, '手填标题')
})

test('核对页新建后选中正确就诊，点一次确认归档，重复点击和退出都不会重复写入', async t => {
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const page = review(t, draft)
  wx.navigateTo = options => options.events.picked({ ...visit, id: 'v4' })
  wx.redirectTo = t.mock.fn()
  wx.showModal = t.mock.fn()
  page.newVisit()
  assert.equal(page.data.form.visitId, 'v4')
  page.input(event({ key: 'title' }, '入院记录'))
  page.input(event({ key: 'org' }, visit.org))
  page.input(event({ key: 'dept' }, visit.dept))
  page.selectDate(event({}, visit.start))
  assert.equal(saved.mock.callCount(), 0)
  await Promise.all([page.finish(), page.finish()])
  page.onUnload()
  assert.equal(saved.mock.callCount(), 1)
  assert.equal(saved.mock.calls[0].arguments[0].status, 'ok')
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/document/index?id=d3')
})

test('编辑已核对资料时退出不写入未确认字段，PDF 不触发图片 OCR', async t => {
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const page = review(t, { ...draft, status: 'ok', ext: 'pdf' })
  page.input(event({ key: 'title' }, '未确认的新标题'))
  await page.recognize()
  page.onHide()
  page.onUnload()
  assert.equal(store.recognize.mock.callCount(), 0)
  assert.equal(saved.mock.callCount(), 0)
})

test('从住院导入会话 PDF，临时文件失效后手工核对归档，能按住院期间日期找到报告', async t => {
  const { fakeFiles, userDir, source, pdf } = require('./fake-files')
  const { buildTimeline } = require('../../miniprogram/services/timeline')
  const fs = fakeFiles()
  wx.env = { USER_DATA_PATH: userDir }
  wx.getFileSystemManager = () => fs
  wx.chooseMessageFile = options => options.success({ tempFiles: [{ ...chatFile, ...source }] })
  wx.redirectTo = t.mock.fn()
  const { id, ...details } = visit
  const savedVisit = store.saveVisit(details)
  const importPage = mount('import', { visitId: savedVisit.id })
  await importPage.choose(event({ source: 'chat' }))
  fs.entries.delete(source.path)
  const doc = store.listDocs()[0]
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/review/index?id=' + doc.id)
  wx.navigateBack = t.mock.fn()
  await mount('review', { id: doc.id }).later()
  assert.equal(wx.navigateBack.mock.callCount(), 1)
  assert.equal(store.getDoc(doc.id).status, 'todo')
  assert.deepEqual(fs.entries.get(store.pathFor(doc)), pdf)
  const find = () => buildTimeline(store.listVisits(), store.listDocs(), { period: '2026-12-01', query: '病理报告' })
  assert.equal(find().length, 0)
  const page = mount('review', { id: doc.id })
  assert.equal(page.data.form.date, '')
  assert.equal(page.data.form.visitId, savedVisit.id)
  page.input(event({ key: 'title' }, '病理报告'))
  page.input(event({ key: 'dept' }, '病理科'))
  page.useVisitFields()
  assert.equal(page.data.form.dept, '病理科')
  assert.equal(page.data.form.org, visit.org)
  page.selectDate(event({}, '2026-12-04'))
  assert.equal(page.data.mismatch, true)
  await page.finish()
  assert.deepEqual(find().map(row => row.id), [savedVisit.id])
  assert.equal(store.getVisit(savedVisit.id).end, visit.end)
})
