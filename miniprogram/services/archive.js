const { isDate, today, withinVisit } = require('./dates')

const docTypes = ['检验', '检查', '病历', '处方', '票据', '其他']
const visitKinds = ['门诊', '住院', '体检']
const unspecified = '原件未注明'
const fieldNames = {
  title: '资料名称', type: '资料类型', date: '资料日期', org: '医院或机构', dept: '科室', examName: '检查名称'
}
const isReport = type => type === '检查' || type === '检验'
const copy = item => {
  if (!item) return item
  const next = { ...item }
  if (item.autoKeys) next.autoKeys = [...item.autoKeys]
  if (item.tags) next.tags = [...item.tags]
  return next
}

// 服务端和小程序共用识别白名单。就诊归属和归档状态只能由档案流程决定。
function recognizedFields(input) {
  const fields = {}
  for (const key of Object.keys(fieldNames)) {
    const value = input && typeof input[key] === 'string' ? input[key].trim() : ''
    if (!value || value === unspecified || value.length > 100) continue
    if (key === 'date' && (!isDate(value) || value > today())) continue
    if (key === 'type' && !docTypes.includes(value)) continue
    fields[key] = value
  }
  if ((fields.type && !isReport(fields.type)) || /^(检查|检验|化验)?报告单?$/.test(fields.examName)) {
    delete fields.examName
  }
  const kind = input && typeof input.visitKind === 'string' ? input.visitKind.trim() : ''
  if (visitKinds.includes(kind)) fields.visitKind = kind
  return fields
}

// 仅比较时消除常见的识别排版差异，保留院区、分院等名称信息。
function nameKey(value = '') {
  const key = value.replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')').toLowerCase()
  return key === unspecified ? '' : key
}

// 核对页预览和实际归档共用这套规则。检查项目不参与科室匹配。
function planVisit({ org = '', date, dept = '', visitKind = '' }, visits) {
  const hospital = nameKey(org)
  if (!hospital || !isDate(date) || date > today()) return {}
  const matches = visits.filter(v => nameKey(v.org) === hospital && withinVisit(v, date))
  if (!matches.length) {
    const kind = visitKinds.includes(visitKind) ? visitKind : '门诊'
    const visitDept = kind === '体检' && dept.trim() === unspecified ? '' : dept.trim()
    return { create: { kind, start: date, org: org.trim(), dept: visitDept } }
  }
  if (matches.length === 1) return { match: matches[0] }
  const department = nameKey(dept)
  if (!department) return { multiple: true }
  const exact = matches.filter(v => nameKey(v.dept) === department)
  return exact.length === 1 ? { match: exact[0] } : { multiple: true }
}

class ArchiveError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ArchiveError'
  }
}

function createArchive(files) {
  const listVisits = () => files.load().visits.map(copy)
  const listDocs = () => files.load().docs.filter(d => d.status !== 'trash').map(copy)
  const trashDocs = () => files.load().docs.filter(d => d.status === 'trash').map(copy)
  const getVisit = id => copy(files.load().visits.find(v => v.id === id)) || null
  const getDoc = id => copy(files.load().docs.find(d => d.id === id && d.status !== 'trash')) || null

  function text(value) {
    const result = typeof value === 'string' ? value.trim() : ''
    if (result.length > 100) throw new ArchiveError('每个字段最多填写 100 个字符。')
    return result
  }

  function noteText(value) {
    const result = typeof value === 'string' ? value.trim() : ''
    if (result.length > 500) throw new ArchiveError('备注最多填写 500 个字符。')
    return result
  }

  function normalizeTags(value) {
    if (value == null || value === '') return []
    if (!Array.isArray(value)) throw new ArchiveError('标签格式有误。')
    const tags = []
    const seen = new Set()
    for (const raw of value) {
      if (typeof raw !== 'string') throw new ArchiveError('标签格式有误。')
      const tag = raw.trim()
      if (!tag) continue
      if (tag.length > 20) throw new ArchiveError('每个标签最多 20 个字符。')
      if (seen.has(tag)) continue
      seen.add(tag)
      tags.push(tag)
    }
    if (tags.length > 10) throw new ArchiveError('单次就诊最多关联 10 个标签。')
    return tags
  }

  function requireVisit(id) {
    const visit = getVisit(id)
    if (!visit) throw new ArchiveError('这次就诊已不存在，请重新选择。')
    return visit
  }

  function buildVisit(input, state) {
    const prior = input.id ? requireVisit(input.id) : null
    const fields = { ...prior, ...input }
    const { kind, start } = fields
    const org = text(fields.org)
    const dept = text(fields.dept)
    const time = kind === '住院' ? '' : text(fields.time)
    const end = kind === '住院' ? text(fields.end) : ''
    const tags = normalizeTags(fields.tags)
    const note = noteText(fields.note)
    if (!visitKinds.includes(kind)) throw new ArchiveError('请选择就诊类型。')
    if (kind === '体检') {
      if (!org || !isDate(start)) throw new ArchiveError('请填写体检机构和有效的体检日期。')
    } else if (!org || !dept || !isDate(start)) {
      throw new ArchiveError('请填写医院、科室和有效的就诊日期。')
    }
    if (end && (!isDate(end) || end < start)) throw new ArchiveError('出院日期无效或早于入院日期。')
    if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ArchiveError('请填写有效的就诊时间。')
    const now = Date.now()
    return {
      id: prior ? prior.id : 'v' + (state.revision + 1),
      kind, org, dept, start, time, end, tags, note,
      createdAt: prior ? prior.createdAt : now, updatedAt: now
    }
  }

  function saveVisit(input) {
    const state = files.load()
    const visit = buildVisit(input, state)
    const visits = input.id ? state.visits.map(v => v.id === visit.id ? visit : v) : [visit, ...state.visits]
    files.commit({ ...state, visits })
    return copy(visit)
  }

  function removeVisit(input, mode) {
    const id = typeof input === 'string' ? input : input && input.id
    const docsMode = typeof input === 'string' ? mode : input && input.docs
    requireVisit(id)
    const state = files.load()
    const hasLinked = state.docs.some(d => d.visitId === id)
    if (hasLinked && docsMode !== 'delete' && docsMode !== 'todo') {
      throw new ArchiveError('还有资料关联本次就诊，请先解除关联。请同时检查待整理和最近删除。')
    }
    const now = Date.now()
    const docs = hasLinked ? state.docs.map(d => {
      if (d.visitId !== id) return d
      if (d.status === 'trash') return { ...d, visitId: '', updatedAt: now }
      if (docsMode === 'delete') {
        const next = { ...d, visitId: '', previousStatus: d.status, status: 'trash', deletedAt: now, updatedAt: now }
        delete next.visitMode
        return next
      }
      const next = { ...d, visitId: '', status: 'todo', updatedAt: now }
      delete next.visitMode
      return next
    }) : state.docs
    files.commit({ ...state, visits: state.visits.filter(v => v.id !== id), docs })
  }

  function replaceDoc(doc, state = files.load()) {
    const next = { ...doc, updatedAt: Date.now() }
    files.commit({ ...state, docs: state.docs.map(d => d.id === next.id ? next : d) })
    return copy(next)
  }

  function saveDoc(input) {
    const prior = getDoc(input.id)
    if (!prior) throw new ArchiveError('找不到这份资料，请返回档案。')
    const fields = { ...prior, ...input }
    const { type, status } = fields
    const title = text(fields.title)
    const examName = isReport(type) ? text(fields.examName) : ''
    const org = text(fields.org)
    const dept = text(fields.dept)
    const date = text(fields.date)
    const dateUnknown = !date && fields.dateUnknown === true
    if (!docTypes.includes(type)) throw new ArchiveError('请选择资料类型。')
    if (date && !isDate(date)) throw new ArchiveError('请核对资料日期。')
    if (status !== 'ok' && status !== 'todo') throw new ArchiveError('资料状态无效。')
    if (prior.status === 'ok' && status !== 'ok') throw new ArchiveError('已归档资料不能被草稿覆盖。')
    if (status === 'ok' && (!title || !org || !dept || (!date && !dateUnknown))) {
      throw new ArchiveError('请填写资料名称、医院、科室和日期，或标记原件未注明的内容。')
    }
    // 部分更新沿用草稿模式，旧客户端明确传入 visitId 时仍尊重其选择。
    const visitMode = 'visitId' in input ? input.visitMode : fields.visitMode
    const visitKind = visitKinds.includes(fields.visitKind) ? fields.visitKind : ''
    // 自动模式下以提交时的档案为准，草稿不新建。新就诊与资料只提交一次。
    let state = files.load()
    let visitId = ''
    if (visitMode === 'auto') {
      const { match, create } = planVisit({ org, date, dept, visitKind }, state.visits)
      if (match) visitId = match.id
      if (create && status === 'ok') {
        const visit = buildVisit(create, state)
        state = { ...state, visits: [visit, ...state.visits] }
        visitId = visit.id
      }
    } else {
      visitId = text(fields.visitId)
      if (visitId) requireVisit(visitId)
    }
    // Only reviewed fields are editable. Never replace a path, file name or
    // byte count with form values.
    const doc = { ...prior, title, type, org, dept, examName, date, dateUnknown, visitId, status }
    // 归档后去掉草稿标记，明确选择的「暂不关联」在下次识别时仍有效。
    delete doc.autoKeys
    delete doc.typeChosen
    delete doc.visitMode
    delete doc.visitKind
    if (visitMode === 'manual' && !visitId) doc.visitMode = 'manual'
    if (status === 'todo') {
      if (visitMode === 'auto') doc.visitMode = 'auto'
      if (visitKind) doc.visitKind = visitKind
      if (fields.typeChosen === true) doc.typeChosen = true
      if (Array.isArray(fields.autoKeys)) {
        const keys = Object.keys(fieldNames).filter(key =>
          fields.autoKeys.includes(key) && doc[key] && doc[key] !== unspecified)
        if (keys.length) doc.autoKeys = keys
      }
    }
    return replaceDoc(doc, state)
  }

  function bindDocs(visitId, docIds) {
    requireVisit(visitId)
    if (!Array.isArray(docIds)) throw new ArchiveError('请选择要关联的资料。')
    const ids = new Set(docIds)
    if (!ids.size) throw new ArchiveError('请选择要关联的资料。')
    const state = files.load()
    const docs = state.docs.map(d => {
      if (!ids.delete(d.id)) return d
      if (d.status !== 'ok' || d.visitId) throw new ArchiveError('只能选择未关联的已归档资料。')
      return { ...d, visitId, updatedAt: Date.now() }
    })
    if (ids.size) throw new ArchiveError('部分资料已不存在，请重新选择。')
    files.commit({ ...state, docs })
  }

  function removeDoc(id) {
    const doc = getDoc(id)
    if (!doc) throw new ArchiveError('资料已移除。')
    return replaceDoc({ ...doc, previousStatus: doc.status, status: 'trash', deletedAt: Date.now() })
  }

  function trashed(id) {
    const doc = files.load().docs.find(d => d.id === id && d.status === 'trash')
    if (!doc) throw new ArchiveError('最近删除中没有这份资料。')
    return doc
  }

  function restoreDoc(id) {
    const { previousStatus, deletedAt, ...doc } = trashed(id)
    return replaceDoc({ ...doc, status: previousStatus })
  }

  function purgeDoc(id) {
    files.purge(trashed(id))
  }

  function newDocument({ ext, size, source, name, visitId = '' }) {
    if (visitId) requireVisit(visitId)
    const snapshot = files.load()
    const now = Date.now()
    return {
      id: 'd' + (snapshot.revision + 1), ext, size, source,
      name: name || (ext === 'pdf' ? '资料.pdf' : '照片.' + ext),
      status: 'todo', visitId, title: '', org: '', dept: '', examName: '',
      type: '其他', date: '', dateUnknown: false, createdAt: now, updatedAt: now
    }
  }

  return {
    listVisits, listDocs, getVisit, getDoc, saveVisit, removeVisit, newDocument,
    saveDoc, bindDocs, removeDoc, trashDocs, restoreDoc, purgeDoc, requireVisit
  }
}

module.exports = { createArchive, docTypes, visitKinds, unspecified, copy, nameKey, planVisit, isReport, fieldNames, recognizedFields }
