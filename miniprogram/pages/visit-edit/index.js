const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { today, isDate } = require('../../services/dates')
const { showDetail, notify } = require('../../services/navigation')

Page({
  onShareAppMessage,
  data: {
    visit: { org: '', dept: '', kind: '门诊', start: '', end: '', time: '' },
    kinds: ['门诊', '住院'], today: '', error: '', missing: false
  },

  onLoad(options) {
    this.pick = options.pick === '1'
    try {
      const visit = options.id ? store.getVisit(options.id) : this.data.visit
      if (!visit) throw new Error('未找到就诊。')
      if (options.id) wx.setNavigationBarTitle({ title: '编辑就诊' })
      else if (isDate(options.date)) visit.start = options.date
      this.setData({ today: today(), visit })
    } catch (_) {
      this.setData({ missing: true })
    }
  },

  update(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ ['visit.' + field]: e.detail.value, error: '' })
  },

  kind(e) {
    this.setData({ 'visit.kind': e.currentTarget.dataset.value, error: '' })
  },

  clear(e) {
    this.setData({ ['visit.' + e.currentTarget.dataset.field]: '', error: '' })
  },

  async save() {
    if (this.saving) return
    const input = { ...this.data.visit }
    if (input.kind === '住院') input.time = ''
    else input.end = ''
    this.saving = true
    try {
      const visit = await store.saveVisit(input)
      if (this.pick) {
        this.getOpenerEventChannel().emit('picked', visit)
        wx.navigateBack()
      } else if (input.id) {
        wx.navigateBack()
      } else {
        showDetail('visit', visit.id, true)
      }
    } catch (error) {
      this.saving = false
      this.setData({ error: error.message })
    }
  },

  remove() {
    wx.showModal({
      title: '删除这次就诊？',
      content: '仅可删除没有关联资料的就诊，删除后无法恢复。',
      confirmText: '删除', confirmColor: '#b63f34',
      success: async result => {
        if (!result.confirm) return
        try {
          await store.removeVisit(this.data.visit.id)
          wx.navigateBack({ delta: 2 })
        } catch (error) { notify(error) }
      }
    })
  },

  cancel() { wx.navigateBack() }
})
