const files = require('./local-files')
const { isDate } = require('./dates')

const docTypes = ['检验', '检查', '病历', '处方', '票据', '其他']
const unspecified = '原件未注明'
const copy = item => item && (item.autoKeys ? { ...item, autoKeys: [...item.autoKeys] } : { ...item })
const listVisits = () => files.load().visits.map(copy)
const listDocs = () => files.load().docs.filter(d => d.status !== 'trash').map(copy)
const trashDocs = () => files.load().docs.filter(d => d.status === 'trash').map(copy)
const getVisit = id => copy(files.load().visits.find(v => v.id === id)) || null
const getDoc = id => copy(files.load().docs.find(d => d.id === id && d.status !== 'trash')) || null

function text(value) {
  const result = typeof value === 'string' ? value.trim() : ''
  if (result.length > 100) throw new Error('每个字段最多填写 100 个字符。')
  return result
}

function requireVisit(id) {
  const visit = getVisit(id)
  if (!visit) throw new Error('这次就诊已不存在，请重新选择。')
  return visit
}

function saveVisit(input) {
  const state = files.load()
  const prior = input.id ? requireVisit(input.id) : null
  const fields = { ...prior, ...input }
  const { kind, start } = fields
  const org = text(fields.org)
  const dept = text(fields.dept)
  const time = kind === '门诊' ? text(fields.time) : ''
  const end = kind === '住院' ? text(fields.end) : ''
  if (kind !== '门诊' && kind !== '住院') throw new Error('请选择就诊类型。')
  if (!org || !dept || !isDate(start)) throw new Error('请填写医院、科室和有效的就诊日期。')
  if (end && (!isDate(end) || end < start)) throw new Error('出院日期无效或早于入院日期。')
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('请填写有效的就诊时间。')
  const now = Date.now()
  const visit = {
    id: prior ? prior.id : 'v' + (state.revision + 1),
    kind, org, dept, start, time, end,
    createdAt: prior ? prior.createdAt : now, updatedAt: now
  }
  const visits = prior ? state.visits.map(v => v.id === prior.id ? visit : v) : [visit, ...state.visits]
  files.commit({ ...state, visits })
  return copy(visit)
}

function removeVisit(id) {
  requireVisit(id)
  const state = files.load()
  if (state.docs.some(d => d.visitId === id)) {
    throw new Error('还有资料关联本次就诊，请先解除关联。请同时检查待整理和最近删除。')
  }
  files.commit({ ...state, visits: state.visits.filter(v => v.id !== id) })
}

function replaceDoc(doc) {
  const state = files.load()
  const next = { ...doc, updatedAt: Date.now() }
  files.commit({ ...state, docs: state.docs.map(d => d.id === next.id ? next : d) })
  return copy(next)
}

function saveDoc(input) {
  const prior = getDoc(input.id)
  if (!prior) throw new Error('找不到这份资料，请返回档案。')
  const fields = { ...prior, ...input }
  const { type, status } = fields
  const title = text(fields.title)
  const org = text(fields.org)
  const dept = text(fields.dept)
  const date = text(fields.date)
  const dateUnknown = !date && fields.dateUnknown === true
  const visitId = text(fields.visitId)
  if (visitId) requireVisit(visitId)
  if (!docTypes.includes(type)) throw new Error('请选择资料类型。')
  if (date && !isDate(date)) throw new Error('请核对资料日期。')
  if (status !== 'ok' && status !== 'todo') throw new Error('资料状态无效。')
  if (prior.status === 'ok' && status !== 'ok') throw new Error('已归档资料不能被草稿覆盖。')
  if (status === 'ok' && (!title || !org || !dept || (!date && !dateUnknown))) {
    throw new Error('请填写资料名称、医院、科室和日期，或标记原件未注明的内容。')
  }
  // Only reviewed fields are editable. Never replace a path, file name or
  // byte count with form values.
  const doc = { ...prior, title, type, org, dept, date, dateUnknown, visitId, status }
  // 草稿只记录哪些字段待核对，不保存识别全文。归档后去掉草稿标记。
  delete doc.autoKeys
  delete doc.typeChosen
  if (status === 'todo') {
    if (fields.typeChosen === true) doc.typeChosen = true
    if (Array.isArray(fields.autoKeys)) {
      const keys = ['title', 'type', 'date', 'org', 'dept'].filter(key =>
        fields.autoKeys.includes(key) && doc[key] && doc[key] !== unspecified)
      if (keys.length) doc.autoKeys = keys
    }
  }
  return replaceDoc(doc)
}

function bindDocs(visitId, docIds) {
  requireVisit(visitId)
  const ids = new Set(docIds)
  if (!ids.size) throw new Error('请选择要关联的资料。')
  const state = files.load()
  const docs = state.docs.map(d => {
    if (!ids.delete(d.id)) return d
    if (d.status !== 'ok' || d.visitId) throw new Error('只能选择未关联的已归档资料。')
    return { ...d, visitId, updatedAt: Date.now() }
  })
  if (ids.size) throw new Error('部分资料已不存在，请重新选择。')
  files.commit({ ...state, docs })
}

function removeDoc(id) {
  const doc = getDoc(id)
  if (!doc) throw new Error('资料已移除。')
  return replaceDoc({ ...doc, previousStatus: doc.status, status: 'trash', deletedAt: Date.now() })
}

function trashed(id) {
  const doc = files.load().docs.find(d => d.id === id && d.status === 'trash')
  if (!doc) throw new Error('最近删除中没有这份资料。')
  return doc
}

function restoreDoc(id) {
  const { previousStatus, deletedAt, ...doc } = trashed(id)
  return replaceDoc({ ...doc, status: previousStatus })
}

function purgeDoc(id) {
  files.purge(trashed(id))
}

async function importOne({ path, name, source, visitId = '' }) {
  if (visitId) requireVisit(visitId)
  const { ext, size } = files.inspect(path)
  const snapshot = files.load()
  for (const saved of snapshot.docs) {
    if (saved.size !== size || saved.ext !== ext) continue
    if (await files.matches(path, saved)) {
      const latest = files.load().docs.find(d => d.id === saved.id)
      if (latest) return { doc: copy(latest), duplicate: true }
    }
  }
  const now = Date.now()
  const doc = {
    id: 'd' + (snapshot.revision + 1), ext, size, source,
    name: name || (ext === 'pdf' ? '资料.pdf' : '照片.' + ext),
    status: 'todo', visitId, title: '', org: '', dept: '',
    type: '其他', date: '', dateUnknown: false, createdAt: now, updatedAt: now
  }
  try {
    await files.copy(path, doc)
    // The user may have edited visits or notes while the copy was in flight.
    if (visitId) requireVisit(visitId)
    const latest = files.load()
    files.commit({ ...latest, docs: [doc, ...latest.docs] })
  } catch (error) {
    files.discard(files.pathFor(doc))
    throw error
  }
  return { doc: copy(doc), duplicate: false }
}

// Serialize imports (including duplicate taps) without blocking normal edits.
let pending = Promise.resolve()
function importFile(input) {
  const task = pending.then(() => importOne(input))
  pending = task.catch(() => {})
  return task
}

module.exports = {
  docTypes, unspecified, listVisits, listDocs, getVisit, getDoc, saveVisit, removeVisit,
  saveDoc, bindDocs, removeDoc, trashDocs, restoreDoc, purgeDoc, importFile, pathFor: files.pathFor
}
