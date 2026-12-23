const test = require('node:test')
const assert = require('node:assert/strict')
const { buildTimeline, buildDocuments, periodLabel } = require('../../miniprogram/services/timeline')

const stay = {
  id: 'v1', kind: '住院', start: '2026-11-26', end: '2026-12-02', time: '',
  org: '安和市第一医院', dept: '消化内科'
}
const morning = { ...stay, id: 'v2', kind: '门诊', start: '2026-12-10', time: '09:10', end: '', dept: '眼科' }
const afternoon = { ...morning, id: 'v3', time: '14:30', dept: '心内科' }
const visits = [morning, stay, afternoon]
const late = {
  id: 'd1', title: '病理检查报告', name: 'REPORT.pdf', org: stay.org, dept: '病理科',
  status: 'ok', date: '2026-12-04', visitId: stay.id, type: '检查'
}
const notes = { ...late, id: 'd2', title: '出院小结', date: '2026-12-02', type: '病历' }
const unknown = { ...late, id: 'd3', title: '缴费票据', date: '', type: '票据', visitId: '' }
const draft = { ...late, id: 'd4', title: '待核对原件', status: 'todo' }
const deleted = { ...late, id: 'd5', title: '已删除原件', status: 'trash' }
const docs = [draft, unknown, notes, deleted, late]
const ids = rows => rows.map(row => row.id)

test('同名报告按申请项目区分，保留组合、加号、缩写和检查部位，可从两种视图检索', () => {
  const names = ['肺炎检测两项、血常规五分类', '流感A+B抗原检测', 'CRP', '皮肤镜检查（头）']
  const reports = names.map((examName, i) => ({
    ...late, id: 'd' + i, type: i === 3 ? '检查' : '检验',
    title: i === 3 ? '皮肤镜检查报告单' : '检验报告单', examName
  }))
  assert.deepEqual(buildDocuments(visits, reports).map(d => d.title), names)
  for (const [index, query] of ['血常规', '流感A+B', 'crp', '皮肤镜 头'].entries()) {
    assert.deepEqual(ids(buildDocuments(visits, reports, { query })), ['d' + index])
    assert.deepEqual(ids(buildTimeline(visits, reports, { query })), [stay.id])
  }
  assert.equal(buildDocuments(visits, reports, { query: '检验报告单' }).length, 3)
  assert.deepEqual(ids(buildDocuments(visits, [{ ...draft, examName: '血常规' }], { query: '血常规' })), [])
})

test('同院同日的门诊保留各自时间和资料，按时间正反排列并按月计数', () => {
  const saved = [{ ...notes, visitId: afternoon.id }]
  const recent = buildTimeline(visits, saved)
  assert.deepEqual(ids(recent), ['v3', 'v2', 'v1'])
  assert.equal(recent[0].summary, '病历 · 1 份')
  assert.equal(recent[1].summary, '尚未添加资料')
  assert.equal(recent[0].monthLabel, '2026年12月')
  assert.equal(recent[0].monthCount, 2)
  assert.equal(recent[1].monthLabel, '')
  assert.equal(recent[1].monthEnd, true)
  assert.equal(recent[1].moment, '09:10')
  assert.equal(recent[1].weekday, '周四')
  assert.equal(recent[2].stayLabel, '12月2日出院')
  assert.deepEqual(ids(buildTimeline(visits, saved, { asc: true })), ['v1', 'v2', 'v3'])
  assert.deepEqual(ids(visits), ['v2', 'v1', 'v3'])
})

test('住院按入院月份呈现，精确日和月份筛选都包含起止边界，迟到报告不会延长住院', () => {
  for (const period of ['2026-11', '2026-12', '2026-11-26', '2026-11-30', '2026-12-01', '2026-12-02']) {
    const result = buildTimeline(visits, docs, { period, kind: '住院' })
    assert.deepEqual(ids(result), ['v1'])
    assert.equal(result[0].monthLabel, '2026年11月')
    assert.equal(result[0].summary, '病历、检查 · 2 份')
  }
  for (const period of ['2026-11-25', '2026-12-03', '2026-12-04', '2027-01']) {
    assert.deepEqual(buildTimeline(visits, docs, { period }), [])
  }
  assert.equal(periodLabel('2026-12-01'), '2026年12月1日')
})

test('跨年长住院包含中间月份，未出院只匹配到当天', () => {
  const long = { ...stay, end: '2027-02-09' }
  const active = { ...stay, end: '' }
  assert.equal(buildTimeline([long], [], { period: '2027-01' })[0].stayLabel, '2027年2月9日出院')
  const today = '2026-12-13'
  assert.equal(buildTimeline([active], [], { period: today, today })[0].stayLabel, '住院中')
  assert.deepEqual(buildTimeline([active], [], { period: '2026-12-14', today }), [])
})

test('诊次搜索可组合日期、机构、科室和报告，不检索未归档、删除和未关联原件', () => {
  assert.deepEqual(ids(buildTimeline(visits, docs, { query: '第一医院 消化  病理检查 2026年12月1日' })), ['v1'])
  assert.deepEqual(ids(buildTimeline(visits, docs, { query: '报告', kind: '门诊' })), [])
  assert.deepEqual(ids(buildTimeline(visits, docs, { query: '眼科', period: '2026-12' })), ['v2'])
  for (const query of ['待核对原件', '已删除原件', '缴费票据', '2026-12-04']) {
    assert.deepEqual(buildTimeline(visits, docs, { query }), [])
  }
})

test('全部资料按报告日期倒序，未知日期排最后，类型、未关联和检索可组合', () => {
  const saved = buildDocuments(visits, docs)
  assert.deepEqual(ids(saved), ['d1', 'd2', 'd3'])
  assert.match(saved[2].subtitle, /日期未注明/)
  assert.deepEqual(ids(buildDocuments(visits, docs, { type: '未关联' })), ['d3'])
  assert.deepEqual(ids(buildDocuments(visits, docs, { type: '病历', query: '出院' })), ['d2'])
  assert.deepEqual(ids(buildDocuments(visits, docs, { query: 'report.PDF 消化内科 2026/12/4' })), ['d1'])
  assert.deepEqual(buildDocuments(visits, docs, { query: '2026.11.26' }), [])
})

test('档案页消费首页入口，返回详情后保留筛选，读取异常后可恢复', t => {
  const store = require('../../miniprogram/services/store')
  let page
  const app = { globalData: { archiveIntent: 'search' } }
  global.Page = config => { page = config }
  global.getApp = () => app
  global.wx = { pageScrollTo() {} }
  t.after(() => { delete global.wx; delete global.getApp; delete global.Page })
  const getDocs = t.mock.method(store, 'listDocs', () => docs)
  t.mock.method(store, 'listVisits', () => visits)
  require('../../miniprogram/pages/archive/index')
  page.setData = patch => {
    for (const [key, value] of Object.entries(patch)) {
      const row = /^rows\[(\d+)\]$/.exec(key)
      if (row) page.data.rows[Number(row[1])] = value
      else page.data[key] = value
    }
  }
  page.onShow()
  assert.equal(app.globalData.archiveIntent, '')
  assert.equal(page.data.mode, 'docs')
  assert.equal(page.data.focusSearch, true)
  assert.equal(page.data.pending, 1)
  assert.equal(page.data.unlinked, 1)
  page.search({ detail: { value: '病理检查' } })
  page.onShow()
  assert.deepEqual(ids(page.data.rows), ['d1'])
  app.globalData.archiveIntent = 'unlinked'
  page.onShow()
  assert.deepEqual(ids(page.data.rows), ['d3'])
  app.globalData.archiveIntent = 'timeline'
  page.onShow()
  page.choosePeriod({ detail: { value: '2026-12-01' }, currentTarget: { dataset: {} } })
  page.onShow()
  assert.deepEqual(ids(page.data.rows), ['v1'])
  assert.equal(page.data.includesStay, true)
  getDocs.mock.mockImplementationOnce(() => { throw new Error('read failed') })
  page.onShow()
  assert.equal(page.data.failed, true)
  assert.equal(page.data.rows.length, 0)
  page.onShow()
  assert.equal(page.data.failed, false)
  assert.deepEqual(ids(page.data.rows), ['v1'])

  const large = Array.from({ length: 68 }, (_, index) => ({ ...late, id: 'report' + index }))
  getDocs.mock.mockImplementation(() => large)
  app.globalData.archiveIntent = 'search'
  page.onShow()
  assert.equal(page.data.total, 68)
  assert.equal(page.data.rows.length, 30)
  page.onReachBottom()
  page.onShow()
  assert.equal(page.data.rows.length, 60)
  page.loadMore()
  assert.equal(new Set(ids(page.data.rows)).size, 68)
  page.search({ detail: { value: '原件未注明' } })
  assert.deepEqual(page.data.rows, [])
})
