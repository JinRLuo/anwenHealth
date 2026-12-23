const { today } = require('./dates')
const { unspecified } = require('./archive')
const colors = { '病历': 'purple', '检验': 'blue', '票据': 'blue', '处方': 'amber' }

// Both accepted precisions are zero-padded and therefore sort chronologically.
function overlaps(visit, period, currentDay) {
  if (!period) return true
  const end = visit.kind === '住院' ? (visit.end || currentDay) : visit.start
  return visit.start.slice(0, period.length) <= period && end.slice(0, period.length) >= period
}

function periodLabel(period) {
  if (!period) return ''
  const [year, month, day] = period.split('-')
  return year + '年' + Number(month) + '月' + (day ? Number(day) + '日' : '')
}

function searchTerms(query) {
  if (!query || !query.trim()) return []
  return query.toLowerCase().trim().split(/\s+/).map(term =>
    term.replace(/^(\d{4})[-.\/年](\d{1,2})(?:[-.\/月](\d{1,2}))?[月日]?$/,
      (_, y, m, d) => y + '-' + m.padStart(2, '0') + (d ? '-' + d.padStart(2, '0') : ''))
  )
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function docText(doc) {
  const exam = doc.examName && doc.examName !== unspecified ? doc.examName.replace(/\s+/g, '') : ''
  return [doc.title, doc.type, doc.org, doc.dept, exam, doc.name].join(' ')
}

function documentTitle(doc) {
  const title = doc.title || doc.name
  const exam = doc.examName
  if (!exam || exam === unspecified || title.includes(exam)) return title
  // 同一天的多张「检验报告单」用项目名区分，保留用户自定义的标题。
  if (!doc.title || /^(检查|检验|化验)?报告单?$/.test(title) || exam.startsWith(title.replace(/报告单?$/, ''))) {
    return exam
  }
  return title + ' · ' + exam
}

function visitLabel(visit) {
  if (visit.kind !== '住院') return ''
  if (!visit.end) return '住院中'
  const label = periodLabel(visit.end)
  return (visit.start.slice(0, 4) === visit.end.slice(0, 4) ? label.slice(5) : label) + '出院'
}

function collectTags(visits) {
  const counts = new Map()
  for (const visit of visits) {
    for (const tag of visit.tags || []) {
      if (tag) counts.set(tag, (counts.get(tag) || 0) + 1)
    }
  }
  return Array.from(counts.keys()).sort((a, b) => counts.get(b) - counts.get(a) || compare(a, b))
}

function buildTimeline(visits, docs, options = {}) {
  const { period, query, kind, tag, asc } = options
  const currentDay = options.today || today()
  const dates = []
  const keywords = []
  searchTerms(query).forEach(term => {
    if (/^\d{4}-\d{2}(-\d{2})?$/.test(term)) dates.push(term)
    else keywords.push(term)
  })

  const byVisit = new Map()
  docs.forEach(doc => {
    if (doc.status !== 'ok' || !doc.visitId) return
    if (!byVisit.has(doc.visitId)) byVisit.set(doc.visitId, [])
    byVisit.get(doc.visitId).push(doc)
  })

  const rows = visits.filter(visit => {
    if (kind && kind !== visit.kind) return false
    if (tag && !(Array.isArray(visit.tags) && visit.tags.includes(tag))) return false
    if (!overlaps(visit, period, currentDay)) return false
    if (!dates.every(date => overlaps(visit, date, currentDay))) return false
    if (!keywords.length) return true
    const reports = (byVisit.get(visit.id) || []).map(docText)
    const text = [visit.org, visit.dept, visit.kind, visit.start, visit.time, visit.end, visitLabel(visit), visit.note || '']
      .concat(visit.tags || [], reports).join(' ').toLowerCase()
    return keywords.every(word => text.includes(word))
  })

  rows.sort((a, b) => {
    const order = compare(a.start, b.start) || compare(a.time || '', b.time || '')
    return (asc ? order : -order) || compare(a.id, b.id)
  })

  const months = new Map()
  rows.forEach(({ start }) => {
    const month = start.slice(0, 7)
    months.set(month, (months.get(month) || 0) + 1)
  })

  return rows.map((visit, index) => {
    const { id, start, kind, org, dept, time } = visit
    const [y, m, d] = start.split('-')
    const dayIndex = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d))).getUTCDay()
    const month = start.slice(0, 7)
    const first = !index || !rows[index - 1].start.startsWith(month)
    const docs = byVisit.get(id) || []
    const types = Array.from(new Set(docs.map(doc => doc.type)))
    const brief = types.slice(0, 3).join('、') + (types.length > 3 ? '等' : '')
    return {
      id, start, org, dept, kind,
      tags: Array.isArray(visit.tags) ? [...visit.tags] : [],
      note: visit.note || '',
      monthLabel: first ? periodLabel(month) : '',
      monthCount: months.get(month),
      monthEnd: index === rows.length - 1 || !rows[index + 1].start.startsWith(month),
      day: d, shortDate: m + '/' + d, weekday: '周' + '日一二三四五六'[dayIndex],
      moment: kind === '住院' ? '入院' : (time || ''),
      stayLabel: visitLabel(visit),
      summary: docs.length ? brief + ' · ' + docs.length + ' 份' : '尚未添加资料'
    }
  })
}

function buildDocuments(visits, docs, options = {}) {
  const { query, type } = options
  const keywords = searchTerms(query)
  const byId = new Map(visits.map(visit => [visit.id, visit]))
  return docs.filter(doc => {
    if (doc.status !== 'ok') return false
    if (type === '未关联' && doc.visitId) return false
    if (type && type !== '全部' && type !== '未关联' && doc.type !== type) return false
    if (!keywords.length) return true
    const visit = byId.get(doc.visitId) || {}
    const text = [docText(doc), doc.date, visit.org, visit.dept, visit.kind, visit.note || '']
      .concat(visit.tags || []).join(' ').toLowerCase()
    return keywords.every(word => text.includes(word))
  }).sort((a, b) => compare(b.date || '', a.date || '') || compare(a.id, b.id))
    .map(doc => ({
      id: doc.id,
      title: documentTitle(doc),
      type: doc.type,
      color: colors[doc.type] || 'green',
      subtitle: (doc.org ? doc.org + ' · ' : '') + (doc.date ? doc.date.replace(/-/g, '.') : '日期未注明')
    }))
}

module.exports = { buildTimeline, buildDocuments, collectTags, periodLabel, documentTitle }
