const test = require('node:test')
const assert = require('node:assert/strict')
const intake = require('../../miniprogram/services/intake')
const store = require('../../miniprogram/services/store')
const ocr = require('../../miniprogram/services/ocr')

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
  global.wx = { setNavigationBarTitle() {}, showToast() {} }
  global.getCurrentPages = () => [{ route: 'pages/home/index' }, { route: 'pages/import/index' }]
})
test.afterEach(() => {
  delete global.wx
  delete global.getCurrentPages
})

test('先征得同意，再选会话文件；确认保存之前不写入本机，聊天发送时间不会传给存储', async t => {
  const getVisit = t.mock.method(store, 'getVisit', () => visit)
  const save = t.mock.method(store, 'importFile', async () => ({ doc: draft, duplicate: false }))
  wx.chooseMessageFile = t.mock.fn(options => options.success({ tempFiles: [chatFile] }))
  wx.redirectTo = t.mock.fn()
  const page = mount('import', { source: 'chat', visitId: visit.id })
  assert.equal(getVisit.mock.calls[0].arguments[0], visit.id)
  await page.choose()
  assert.equal(wx.chooseMessageFile.mock.callCount(), 0)
  page.agree(event({}, ['yes']))
  await page.choose()
  const picker = wx.chooseMessageFile.mock.calls[0].arguments[0]
  assert.equal(picker.count, 1)
  assert.equal(picker.type, 'all')
  assert.equal(page.data.file.pdf, true)
  assert.equal(save.mock.callCount(), 0)
  wx.openDocument = t.mock.fn(options => options.success())
  await page.preview()
  assert.equal(wx.openDocument.mock.calls[0].arguments[0].showMenu, false)
  await Promise.all([page.save(event()), page.save(event())])
  assert.equal(save.mock.callCount(), 1)
  assert.deepEqual(save.mock.calls[0].arguments[0], {
    path: chatFile.path, name: chatFile.name, source: '微信聊天', visitId: visit.id
  })
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/review/index?id=d3')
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

test('保存中断允许原页重试，重复导入不覆盖归属，已删除时定位最近删除', async t => {
  const page = mount('import', { source: 'chat' })
  page.data.consent = true
  page.data.file = chatFile
  const save = t.mock.method(store, 'importFile', async () => { throw new Error('空间不足') })
  wx.redirectTo = t.mock.fn()
  wx.showModal = options => options.success({ confirm: true })
  const later = event({ action: 'later' })
  await page.save(later)
  assert.equal(page.data.error, '空间不足')
  assert.equal(page.data.saving, false)
  assert.equal(wx.redirectTo.mock.callCount(), 0)
  save.mock.mockImplementation(async () => ({ doc: { ...draft, status: 'trash' }, duplicate: true }))
  await page.save(later)
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/queue/index?mode=trash')
})

test('住院期间只有一条匹配才给出候选，跨院、出院后与多次就诊需人工确认', () => {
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
    assert.equal(linked.visitIndex, 1)
  }
})

function review(t, doc) {
  t.mock.method(store, 'getDoc', () => doc)
  t.mock.method(store, 'pathFor', () => 'wxfile://usr/test.png')
  t.mock.method(store, 'listVisits', () => [visit])
  return mount('review', { id: doc.id })
}

test('OCR 自动补空并重置确认，保留已填和明确未注明的值，草稿不含识别全文', async t => {
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const page = review(t, draft)
  const fields = { org: visit.org, title: '识别标题', type: '检查', date: '2026-12-01' }
  t.mock.method(ocr, 'recognize', async () => ({ text: '识别样本', fields }))
  page.input(event({ key: 'title' }, '手填标题'))
  page.toggleUnknown(event({ key: 'date' }))
  page.confirm(event({}, ['yes']))
  await page.recognize()
  assert.deepEqual(page.data.autoFields, { type: true, org: true })
  assert.equal(page.data.form.type, '检查')
  assert.equal(page.data.typeIndex, intake.docTypes.indexOf('检查'))
  assert.equal(page.data.showText, false)
  const suggestions = page.data.suggestions
  for (const key of ['title', 'date']) assert.equal(suggestions.find(x => x.key === key).fillable, false)
  assert.equal(page.data.confirmed, false)
  assert.equal(page.data.form.org, visit.org)
  page.onHide()
  page.onUnload()
  assert.equal(saved.mock.callCount(), 1)
  const input = saved.mock.calls[0].arguments[0]
  assert.equal(input.status, 'todo')
  assert.equal(input.title, '手填标题')
  assert.equal(input.dateUnknown, true)
  assert.deepEqual(input.autoKeys, ['type', 'org'])
  assert.ok(!JSON.stringify(input).includes('识别样本'))
})

test('单段 OCR 直接填入五项并刷新就诊建议，清除自动值时保留人工修正', async t => {
  const page = review(t, draft)
  const text = '示例医院 检 验 报 告 单姓 名：样例 科 室：消化内科年 龄：22 报 告 时 间：2026-12-01 10:10 打印时间：2026-12-03'
  t.mock.method(ocr, 'recognize', async () => ({ text, fields: ocr.suggest(text) }))
  await page.recognize()
  assert.deepEqual(page.data.form, {
    title: '检验报告单', org: visit.org, dept: visit.dept, type: '检验',
    date: '2026-12-01', dateUnknown: false, visitId: ''
  })
  assert.equal(page.data.autoCount, 5)
  assert.equal(page.data.candidateId, visit.id)
  assert.equal(page.data.showText, false)
  page.input(event({ key: 'dept' }, '人工修正'))
  assert.equal(page.data.autoCount, 4)
  page.clearAutoFields()
  assert.equal(page.data.autoCount, 0)
  assert.equal(page.data.form.dept, '人工修正')
  assert.equal(page.data.form.type, '其他')
  assert.equal(page.data.form.org, '')
  assert.equal(page.data.candidateId, '')
  assert.equal(page.data.suggestions.find(x => x.key === 'type').fillable, true)
  await page.recognize()
  assert.equal(page.data.form.type, '检验')
  assert.equal(page.data.form.dept, '人工修正')
})

test('重试不替换已有值，手选其他和未注明优先，拒绝无效值及就诊 ID', async t => {
  const page = review(t, draft)
  page.selectType(event({}, intake.docTypes.indexOf('其他')))
  page.toggleUnknown(event({ key: 'org' }))
  const fields = { type: '检验', org: visit.org, date: '2999-12-31', visitId: visit.id, title: '原始标题', dept: '字'.repeat(101) }
  t.mock.method(ocr, 'recognize', async () => ({ text: '样本', fields }))
  await page.recognize()
  fields.title = '新标题'
  await page.recognize()
  assert.deepEqual(page.data.autoFields, { title: true })
  assert.equal(page.data.form.title, '原始标题')
  assert.equal(page.data.form.type, '其他')
  assert.equal(page.data.form.org, intake.unspecified)
  assert.equal(page.data.form.visitId, '')
  assert.equal(page.data.form.date, '')
})

test('草稿恢复自动值标记和手选其他，修改已归档资料时不自动补写', async t => {
  const doc = { ...draft, org: visit.org, typeChosen: true, autoKeys: ['org'] }
  const page = review(t, doc)
  t.mock.method(ocr, 'recognize', async () => ({ text: '样例', fields: { type: '病历', dept: visit.dept } }))
  assert.equal(page.data.autoCount, 1)
  await page.recognize()
  assert.equal(page.data.form.type, '其他')
  assert.equal(page.data.autoCount, 2)
  doc.status = 'ok'
  const editing = mount('review', { id: doc.id })
  await editing.recognize()
  assert.equal(editing.data.autoCount, 0)
  assert.equal(editing.data.form.dept, '')
  assert.equal(editing.dirty, undefined)
})

test('取消或切到后台立即解除识别状态，旧回调不会覆盖重试结果或手填字段', async t => {
  const page = review(t, draft)
  const jobs = []
  const cancel = t.mock.method(ocr, 'cancel', () => {})
  t.mock.method(ocr, 'recognize', (path, page, progress) => new Promise(resolve => {
    jobs.push({ progress, resolve })
  }))
  const first = page.recognize()
  jobs[0].progress('启动微信识别')
  assert.equal(page.data.ocrStage, '启动微信识别')
  page.cancelRecognition()
  assert.equal(page.data.recognizing, false)
  const retry = page.recognize()
  jobs[1].progress('识别文字')
  jobs[0].progress('处理图片')
  jobs[0].resolve({ text: '旧结果', fields: {} })
  await first
  assert.equal(page.data.recognizing, true)
  assert.equal(page.data.ocrStage, '识别文字')
  assert.equal(page.data.recognizedText, '')
  page.input(event({ key: 'title' }, '手填标题'))
  jobs[1].resolve({ text: '新结果', fields: { title: '识别标题' } })
  await retry
  assert.equal(page.data.suggestions[0].fillable, false)
  assert.equal(page.data.form.title, '手填标题')
  assert.equal(page.data.recognizing, false)
  const last = page.recognize()
  t.mock.method(store, 'saveDoc', input => input)
  page.onHide()
  assert.equal(page.data.recognizing, false)
  jobs[2].resolve({ text: '后台结果', fields: {} })
  await last
  assert.equal(page.data.recognizedText, '新结果')
  assert.equal(page.data.ocrError, '')
  assert.equal(cancel.mock.callCount(), 2)
})

test('微信识别超时后恢复按钮，允许再次识别', async t => {
  const page = review(t, draft)
  const recognize = t.mock.method(ocr, 'recognize', async () => { throw new Error('识别文字超时') })
  await page.recognize()
  assert.equal(page.data.recognizing, false)
  assert.match(page.data.ocrError, /超时/)
  recognize.mock.mockImplementation(async () => ({ text: '重试成功', fields: {} }))
  await page.recognize()
  assert.equal(page.data.ocrError, '')
  assert.equal(page.data.recognizedText, '重试成功')
  assert.equal(page.data.showText, false)
  assert.equal(page.data.autoCount, 0)
  page.toggleText()
  assert.equal(page.data.showText, true)
})

test('核对页新建后选中正确就诊，错误勾选不归档，归档后不再用草稿覆盖', t => {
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
  page.finish()
  assert.equal(saved.mock.callCount(), 0)
  page.confirm(event({}, ['yes']))
  page.finish()
  page.onUnload()
  assert.equal(saved.mock.callCount(), 1)
  assert.equal(saved.mock.calls[0].arguments[0].status, 'ok')
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/document/index?id=d3')
})

test('编辑已核对资料时退出不写入未确认字段，PDF 不触发图片 OCR', async t => {
  const saved = t.mock.method(store, 'saveDoc', input => input)
  const recognize = t.mock.method(ocr, 'recognize')
  const page = review(t, { ...draft, status: 'ok', ext: 'pdf' })
  page.input(event({ key: 'title' }, '未确认的新标题'))
  await page.recognize()
  page.onHide()
  page.onUnload()
  assert.equal(recognize.mock.callCount(), 0)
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
  importPage.agree(event({}, ['yes']))
  await importPage.choose()
  await importPage.save(event({ action: 'later' }))
  assert.equal(wx.redirectTo.mock.calls[0].arguments[0].url, '/pages/queue/index?visitId=' + savedVisit.id)
  fs.entries.delete(source.path)
  const doc = store.listDocs()[0]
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
  page.confirm(event({}, ['yes']))
  page.finish()
  assert.deepEqual(find().map(row => row.id), [savedVisit.id])
  assert.equal(store.getVisit(savedVisit.id).end, visit.end)
})
