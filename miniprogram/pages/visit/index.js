const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { showDetail, notify } = require('../../services/navigation')
const { documentTitle } = require('../../services/timeline')

function describeDate(visit, doc) {
  if (!doc.date) return '日期未注明'
  if (doc.date < visit.start) return visit.kind === '体检' ? '体检前资料' : '就诊前资料'
  if (visit.kind !== '住院' && doc.date > visit.start) return visit.kind === '体检' ? '体检后出具' : '就诊后出具'
  if (visit.end && doc.date > visit.end) return '出院后出具'
  return ''
}

Page({
  onShareAppMessage,
  data: { visit: null, filters: [], type: '全部', total: 0, rows: [], pending: 0 },

  onLoad({ id }) { this.id = id },

  onShow() {
    try {
      const visit = store.getVisit(this.id)
      if (!visit) throw new Error('未找到就诊')
      wx.setNavigationBarTitle({ title: visit.kind + '详情' })
      const linked = store.listDocs().filter(doc => doc.visitId === visit.id)
      this.docs = linked.filter(doc => doc.status === 'ok').sort((a, b) =>
        (a.date || '9999').localeCompare(b.date || '9999') || a.createdAt - b.createdAt)
        .map(doc => ({
          id: doc.id, title: documentTitle(doc), type: doc.type,
          color: ({ '病历': 'purple', '检验': 'blue', '票据': 'blue', '处方': 'amber' })[doc.type] || 'green',
          subtitle: [doc.date, doc.ext.toUpperCase()].filter(Boolean).join(' · '),
          note: describeDate(visit, doc)
        }))
      const filters = ['全部', ...new Set(this.docs.map(item => item.type))]
      this.setData({
        visit, filters, total: this.docs.length, pending: linked.length - this.docs.length
      })
      this.filter(filters.includes(this.data.type) ? this.data.type : '全部')
    } catch (_) { this.setData({ visit: null }) }
  },

  filter(type) {
    this.setData({ type, rows: this.docs.filter(item => type === '全部' || item.type === type) })
  },
  choose(e) { this.filter(e.currentTarget.dataset.type) },
  open(e) { showDetail('document', e.currentTarget.dataset.id) },
  edit() {
    const url = '/pages/visit-edit/index?id=' + encodeURIComponent(this.id)
    const fallback = () => wx.redirectTo({ url, fail: () => notify(new Error('无法打开编辑页面，请重试。')) })
    if (typeof getCurrentPages === 'function' && getCurrentPages().length >= 10) fallback()
    else wx.navigateTo({ url, fail: fallback })
  },
  attach() { wx.navigateTo({ url: '/pages/import/index?visitId=' + this.id }) },
  bind() { wx.navigateTo({ url: '/pages/bind/index?visitId=' + this.id }) },
  queue() { wx.navigateTo({ url: '/pages/queue/index?visitId=' + this.id }) }
})
