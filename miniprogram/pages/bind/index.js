const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { withinVisit, describe } = require('../../services/dates')
const { notify } = require('../../services/navigation')
const { documentTitle } = require('../../services/timeline')

Page({
  onShareAppMessage,
  data: { visitsLabel: '', rows: [], count: 0, mismatch: false, failed: false },
  onLoad(options) {
    try {
      const visit = store.getVisit(options.visitId)
      if (!visit) throw new Error()
      this.visitId = visit.id
      const rows = store.listDocs()
        .filter(d => d.status === 'ok' && !d.visitId)
        .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
        .map(d => ({
          id: d.id, title: documentTitle(d), org: d.org, date: d.date || '未注明日期', selected: false,
          mismatch: d.org !== visit.org || !withinVisit(visit, d.date)
        }))
      this.setData({ rows, visitsLabel: visit.org + ' · ' + describe(visit) })
    } catch (_) {
      this.setData({ failed: true })
    }
  },
  toggle(e) {
    const rows = this.data.rows
    const index = e.currentTarget.dataset.index
    rows[index].selected = !rows[index].selected
    const picked = rows.filter(r => r.selected)
    this.setData({ rows, count: picked.length, mismatch: picked.some(row => row.mismatch) })
  },
  save() {
    const ids = this.data.rows.filter(row => row.selected).map(row => row.id)
    if (!ids.length) return
    const commit = async () => {
      try {
        await store.bindDocs(this.visitId, ids)
        wx.navigateBack()
      } catch (error) { notify(error) }
    }
    if (!this.data.mismatch) return commit()
    wx.showModal({
      title: '请再次确认归属',
      content: '所选资料的医院或日期与这次就诊不一致，或原件未注明。确认它们都属于这次就诊吗？',
      confirmText: '确认关联', success: res => { if (res.confirm) commit() }
    })
  },
  back() { wx.navigateBack() }
})
