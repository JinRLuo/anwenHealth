const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

const { fakeFiles, userDir, source, pdf, base } = require('./fake-files')
const stay = { kind: '住院', org: '测试医院', dept: '一科', start: '2026-11-26', end: '2026-12-02' }
const reviewed = {
  status: 'ok', title: '病理报告', type: '检查', date: '2026-12-04', org: stay.org, dept: stay.dept
}

let store, fs
function reload() {
  delete require.cache[require.resolve('../../miniprogram/services/store')]
  delete require.cache[require.resolve('../../miniprogram/services/local-files')]
  store = require('../../miniprogram/services/store')
}

beforeEach(() => {
  fs = fakeFiles()
  global.wx = { env: { USER_DATA_PATH: userDir }, getFileSystemManager: () => fs }
  reload()
})

test('就诊日期、时间和起止校验，同日门诊独立，编辑保留标识', () => {
  assert.deepEqual(store.listVisits(), [])
  assert.equal(store.getVisit('missing'), null)
  for (const patch of [{ org: ' ' }, { dept: '' }, { start: '2026-02-29' }, { end: '2026-11-25' },
    { kind: '门诊', time: '24:10' }, { kind: '其他' }]) {
    assert.throws(() => store.saveVisit({ ...stay, ...patch }))
  }
  const a = store.saveVisit({ ...stay, kind: '门诊', time: '09:10' })
  const b = store.saveVisit({ ...stay, kind: '门诊', time: '14:30' })
  assert.notEqual(a.id, b.id)
  assert.equal(b.end, '')
  const edit = store.saveVisit({ ...a, kind: '住院' })
  assert.equal(edit.time, '')
  a.org = '不应改变已存数据'
  reload()
  assert.deepEqual(store.getVisit(a.id), edit)
  store.removeVisit(a.id)
  assert.deepEqual(store.listVisits(), [b])
})

test('体检类型允许不填科室，就诊记录支持标签与备注校验及持久化', () => {
  const checkup = store.saveVisit({
    kind: '体检', org: '安和体检中心', dept: '', start: '2026-12-08', time: '08:30', end: '2026-12-09',
    tags: [' 年度体检 ', '复查', '复查', ''], note: ' 空腹抽血\n下周取报告 '
  })
  assert.equal(checkup.kind, '体检')
  assert.equal(checkup.dept, '')
  assert.equal(checkup.time, '08:30')
  assert.equal(checkup.end, '')
  assert.deepEqual(checkup.tags, ['年度体检', '复查'])
  assert.equal(checkup.note, '空腹抽血\n下周取报告')
  checkup.tags.push('不应修改存储')
  reload()
  assert.deepEqual(store.getVisit(checkup.id).tags, ['年度体检', '复查'])
  assert.equal(store.getVisit(checkup.id).note, '空腹抽血\n下周取报告')
  const updated = store.saveVisit({ id: checkup.id, dept: '体检中心' })
  assert.deepEqual(updated.tags, ['年度体检', '复查'])
  assert.equal(updated.note, '空腹抽血\n下周取报告')
  for (const bad of [
    { kind: '体检', org: ' ', start: '2026-12-08' },
    { ...checkup, tags: '复查' },
    { ...checkup, tags: ['a'.repeat(21)] },
    { ...checkup, tags: Array.from({ length: 11 }, (_, i) => '标签' + i) },
    { ...checkup, note: '字'.repeat(501) }
  ]) {
    assert.throws(() => store.saveVisit(bad))
  }
})

test('原件逐字节持久化。待核对、草稿、跨月住院和出院后报告归属均可恢复', async () => {
  const v = store.saveVisit(stay)
  const { doc, duplicate } = await store.importFile({ ...source, visitId: v.id })
  assert.equal(duplicate, false)
  assert.equal(doc.status, 'todo')
  assert.equal(doc.date, '')
  assert.equal(doc.size, pdf.length)
  assert.equal(doc.visitId, v.id)
  const path = store.pathFor(doc)
  assert.match(path, /\/d\d+\.pdf$/)
  fs.entries.delete(source.path)
  assert.throws(() => store.removeVisit(v.id), /关联/)
  assert.throws(() => store.saveDoc({ id: doc.id, status: 'ok' }), /填写/)
  const draft = store.saveDoc({ id: doc.id, title: '初稿' })
  reload()
  assert.deepEqual(store.getDoc(doc.id), draft)
  const done = store.saveDoc({ id: doc.id, ...reviewed, name: '其他文件', size: 0, ext: 'jpg' })
  assert.equal(done.name, source.name)
  assert.equal(done.size, pdf.length)
  assert.equal(store.pathFor(done), path)
  assert.deepEqual(fs.entries.get(path), pdf)
  assert.throws(() => store.saveDoc(draft), /草稿/)
  assert.throws(() => store.saveDoc({ id: doc.id, visitId: 'missing' }), /就诊/)
  assert.equal(store.getDoc(doc.id).date, reviewed.date)
  assert.equal(store.getVisit(v.id).end, stay.end)
})

test('自动填入的来源标记仅限表单字段，重开草稿时保留，归档后移除', async () => {
  fs.entries.set(source.path, Buffer.from('ffd8ffe012345678', 'hex'))
  const { doc } = await store.importFile({ path: source.path, source: '拍照' })
  const saved = store.saveDoc({ id: doc.id, title: '检验报告单', typeChosen: true, autoKeys: ['title', 'visitId', 'name'], recognizedText: '识别全文' })
  assert.deepEqual(saved.autoKeys, ['title'])
  saved.autoKeys.push('dept')
  assert.deepEqual(store.getDoc(doc.id).autoKeys, ['title'])
  reload()
  const draft = store.getDoc(doc.id)
  assert.equal(draft.typeChosen, true)
  assert.deepEqual(draft.autoKeys, ['title'])
  assert.equal(draft.recognizedText, undefined)
  const done = store.saveDoc({ id: doc.id, ...reviewed })
  assert.equal(done.autoKeys, undefined)
  assert.equal(done.typeChosen, undefined)
})

test('检查名与科室分别保存，检验名称可更正，改成非报告类型后不残留', async () => {
  const { doc } = await store.importFile(source)
  assert.equal(doc.examName, '')
  const draft = store.saveDoc({
    id: doc.id, ...reviewed, type: '检验', examName: ' 流感A+B抗原检测 ', status: 'todo',
    autoKeys: ['dept', 'examName'], visitMode: 'auto'
  })
  assert.deepEqual(draft.autoKeys, ['dept', 'examName'])
  assert.equal(draft.examName, '流感A+B抗原检测')
  assert.throws(() => store.saveDoc({ id: doc.id, examName: '字'.repeat(101) }), /100/)
  const done = store.saveDoc({ id: doc.id, examName: '血常规五分类', status: 'ok' })
  assert.equal(done.autoKeys, undefined)
  assert.equal(store.getVisit(done.visitId).dept, reviewed.dept)
  store.removeDoc(done.id)
  store.restoreDoc(done.id)
  reload()
  assert.equal(store.getDoc(done.id).examName, '血常规五分类')
  assert.equal(store.saveDoc({ id: doc.id, type: '病历' }).examName, '')
})

test('自动新建门诊和资料一次提交，草稿、校验失败、写入失败及重试均不留空就诊', async () => {
  const { doc } = await store.importFile(source)
  const input = { id: doc.id, ...reviewed, visitMode: 'auto' }
  const draft = store.saveDoc({ ...input, status: 'todo' })
  assert.equal(draft.visitMode, 'auto')
  assert.equal(draft.visitId, '')
  assert.throws(() => store.saveDoc({ ...input, title: ' ' }), /请填写/)
  assert.deepEqual(store.listVisits(), [])
  const rename = fs.renameSync
  fs.renameSync = () => { throw new Error('no space left') }
  assert.throws(() => store.saveDoc(input), /未能写入/)
  fs.renameSync = rename
  reload()
  assert.deepEqual(store.getDoc(doc.id), draft)
  assert.deepEqual(store.listVisits(), [])
  const archived = store.saveDoc({ id: doc.id, status: 'ok' })
  assert.equal(archived.visitMode, undefined)
  assert.equal(archived.visitId, 'v4')
  assert.deepEqual(fs.readdirSync(base).sort(), ['d2.pdf', 'index-4.json'])
  reload()
  const visit = store.getVisit(archived.visitId)
  assert.equal(visit.kind, '门诊')
  assert.equal(visit.start, reviewed.date)
  assert.equal(visit.org, reviewed.org)
  assert.equal(visit.dept, reviewed.dept)
  assert.equal(visit.time, '')
  assert.equal(store.saveDoc(input).visitId, visit.id)
  assert.equal(store.listVisits().length, 1)
})

test('归档时按最新就诊匹配，忽略过时的预选 ID，医院和日期不明确时不新建', async () => {
  const { doc } = await store.importFile(source)
  const input = { id: doc.id, ...reviewed, visitMode: 'auto' }
  store.saveDoc({ ...input, status: 'todo' })
  const visit = store.saveVisit({ ...stay, kind: '门诊', start: reviewed.date })
  assert.equal(store.saveDoc({ ...input, visitId: '已过时' }).visitId, visit.id)
  assert.equal(store.saveDoc({ ...input, visitMode: 'manual', visitId: '' }).visitId, '')
  reload()
  assert.equal(store.getDoc(doc.id).visitMode, 'manual')
  store.saveVisit({ ...stay, kind: '门诊', start: reviewed.date, time: '09:30' })
  for (const patch of [{}, { org: store.unspecified }, { date: '', dateUnknown: true }]) {
    assert.equal(store.saveDoc({ ...input, ...patch }).visitId, '')
  }
  assert.equal(store.listVisits().length, 2)
})

test('相机照片按文件头确定类型。未知日期与明确填写的日期互斥', async () => {
  fs.entries.set(source.path, Buffer.from('ffd8ffe012345678', 'hex'))
  const { doc } = await store.importFile({ path: source.path, source: '拍照' })
  assert.equal(doc.name, '照片.jpg')
  assert.equal(doc.ext, 'jpg')
  const unknown = store.saveDoc({ id: doc.id, ...reviewed, dept: store.unspecified, date: '', dateUnknown: true })
  assert.equal(unknown.date, '')
  assert.equal(unknown.dateUnknown, true)
  assert.equal(store.saveDoc({ id: doc.id, date: '2026-12-06' }).dateUnknown, false)
  fs.entries.set(source.path, Buffer.from('89504e470d0a1a0a', 'hex'))
  const image = await store.importFile({ path: source.path, source: '相册' })
  assert.equal(image.doc.ext, 'png')
})

test('重复点击只存一份。重命名和跨块同大小异内容的文件分别判定', async () => {
  const large = Buffer.concat([pdf, Buffer.alloc(270000)])
  fs.entries.set(source.path, large)
  const [one, two] = await Promise.all([store.importFile(source), store.importFile({ ...source, name: '改名.pdf' })])
  assert.equal(one.duplicate, false)
  assert.deepEqual(two, { duplicate: true, doc: one.doc })
  large[large.length - 1] = 42
  const second = await store.importFile(source)
  assert.equal(second.duplicate, false)
  assert.notEqual(second.doc.id, one.doc.id)
  assert.equal(store.listDocs().length, 2)
})

test('批量关联全部成功或全部撤销。可重新指定或取消归属', async () => {
  const v = store.saveVisit(stay)
  const v2 = store.saveVisit(stay)
  const { doc } = await store.importFile(source)
  assert.throws(() => store.bindDocs(v.id, [doc.id]))
  store.saveDoc({ id: doc.id, ...reviewed })
  assert.throws(() => store.bindDocs(v.id, [doc.id, 'missing']))
  assert.equal(store.getDoc(doc.id).visitId, '')
  store.bindDocs(v.id, [doc.id])
  assert.equal(store.getDoc(doc.id).visitId, v.id)
  assert.throws(() => store.bindDocs(v2.id, [doc.id]))
  assert.equal(store.saveDoc({ id: doc.id, visitId: v2.id }).visitId, v2.id)
  assert.equal(store.saveDoc({ id: doc.id, visitId: '' }).visitId, '')
})

test('回收站不进入普通查询，恢复还原状态。永久删除后原件与元数据均移除', async () => {
  const visit = store.saveVisit(stay)
  const { doc } = await store.importFile({ ...source, visitId: visit.id })
  const path = store.pathFor(doc)
  assert.throws(() => store.purgeDoc(doc.id))
  store.removeDoc(doc.id)
  assert.equal(store.restoreDoc(doc.id).status, 'todo')
  store.saveDoc({ id: doc.id, ...reviewed })
  store.removeDoc(doc.id)
  reload()
  assert.deepEqual(store.listDocs(), [])
  assert.equal(store.getDoc(doc.id), null)
  assert.equal(store.trashDocs().length, 1)
  assert.throws(() => store.removeVisit(visit.id))
  const dup = await store.importFile(source)
  assert.equal(dup.duplicate, true)
  assert.equal(dup.doc.status, 'trash')
  const restored = store.restoreDoc(doc.id)
  assert.equal(restored.status, 'ok')
  assert.equal(restored.visitId, visit.id)
  store.removeDoc(doc.id)
  store.purgeDoc(doc.id)
  reload()
  assert.deepEqual(store.trashDocs(), [])
  assert(!fs.entries.has(path))
  assert.deepEqual(fs.entries.get(source.path), pdf)
  for (const payload of fs.entries.values()) assert(!payload.includes(reviewed.title))
  store.removeVisit(visit.id)
})

test('不支持的格式、不可读文件、复制或校验失败均不残留半条记录', async () => {
  assert.deepEqual(store.listDocs(), [])
  await assert.rejects(store.importFile({ ...source, path: 'private/path' }), /^Error: 文件无法读取/)
  fs.entries.set(source.path, Buffer.from('not a PDF'))
  await assert.rejects(store.importFile(source), /仅支持/)
  fs.entries.set(source.path, pdf)
  fs.copyFile = ({ fail }) => fail({ errMsg: 'storage full: private/path' })
  await assert.rejects(store.importFile(source), /未能保存原件/)
  fs.copyFile = ({ destPath, success }) => {
    fs.entries.set(destPath, Buffer.alloc(pdf.length))
    success()
  }
  await assert.rejects(store.importFile(source), /校验失败/)
  assert.deepEqual(store.listDocs(), [])
  assert.deepEqual(fs.readdirSync(base), ['index-1.json'])
})

test('写入索引失败时回滚副本；重新启动清理未发布副本并保留上次成功写入的索引', async () => {
  const existing = store.saveVisit(stay)
  const rename = fs.renameSync
  fs.renameSync = () => { throw new Error('no space left') }
  await assert.rejects(store.importFile(source), /未能写入/)
  assert.deepEqual(fs.readdirSync(base), ['index-2.json'])
  fs.renameSync = rename
  fs.entries.set(base + '/pending', Buffer.from('{'))
  fs.entries.set(base + '/d3.pdf', pdf)
  reload()
  assert.deepEqual(store.listVisits(), [existing])
  assert.deepEqual(store.listDocs(), [])
  assert.deepEqual(fs.readdirSync(base), ['index-2.json'])
})

test('索引异常时停止写入并保留原件', async () => {
  const { doc } = await store.importFile(source)
  for (const contents of ['{', JSON.stringify({ revision: 2, visits: [], docs: [doc, doc] })]) {
    fs.entries.set(base + '/index-2.json', Buffer.from(contents))
    reload()
    assert.throws(() => store.saveVisit(stay), /无法读取/)
    assert.deepEqual(fs.entries.get(store.pathFor(doc)), pdf)
  }
})

test('原件或过期索引未能彻底移除时保留回收站记录，可重试', async () => {
  const { doc } = await store.importFile(source)
  const path = store.pathFor(doc)
  store.removeDoc(doc.id)
  const unlink = fs.unlinkSync
  for (const block of [p => p === path, p => p.endsWith('.json')]) {
    fs.unlinkSync = p => {
      if (block(p)) throw new Error('file busy ' + p)
      unlink(p)
    }
    assert.throws(() => store.purgeDoc(doc.id), /未能删除原件/)
    fs.unlinkSync = unlink
    reload()
    assert.deepEqual(fs.entries.get(path), pdf)
    assert.equal(store.trashDocs()[0].id, doc.id)
  }
  store.purgeDoc(doc.id)
  assert.equal(fs.entries.has(path), false)
  assert.equal(fs.readdirSync(base).length, 1)
})

test('复制期间的同步编辑不丢失，原就诊被删除时撤销保存', async () => {
  const original = fs.copyFile
  fs.copyFile = options => { store.saveVisit(stay); original(options) }
  await store.importFile(source)
  const v = store.listVisits()[0]
  assert.equal(v.org, stay.org)
  fs.copyFile = options => { store.removeVisit(v.id); original(options) }
  fs.entries.set(source.path, Buffer.concat([pdf, Buffer.from(' ')]))
  await assert.rejects(store.importFile({ ...source, visitId: v.id }), /就诊已不存在/)
  assert.equal(store.listDocs().length, 1)
  assert.equal(store.listVisits().length, 0)
})
