function today() {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(n => n < 10 ? '0' + n : String(n)).join('-')
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const check = new Date(Date.UTC(year, month - 1, day))
  return year >= 1900 && check.toISOString().slice(0, 10) === value
}

function withinVisit(visit, date) {
  if (!visit || !isDate(date)) return false
  if (visit.kind !== '住院') return date === visit.start
  return date >= visit.start && date <= (visit.end || today())
}

function describe(visit) {
  const time = visit.kind === '住院' ? ' 至 ' + (visit.end || '住院中') : (visit.time ? ' ' + visit.time : '')
  return [visit.start + time, visit.dept, visit.kind].filter(Boolean).join(' · ')
}

module.exports = { today, isDate, withinVisit, describe }
