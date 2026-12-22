const { openTab, entry } = require('../../services/cloud-entry')
const store = require('../../services/store')
const { storageLimit, usedBytes } = require('../../services/storage-limits')
const { formatBytes } = require('../../services/plans')
const { onShareAppMessage } = require('../../services/share')

Page({
  ...entry,
  onShareAppMessage,
  data: {
    failed: false, trash: 0, pending: 0, saved: 0, visits: 0,
    size: '', storageLimit, member: false, cloud: false
  },
  onShow() {
    return openTab(this, () => {
      try {
        const docs = store.listDocs()
        const trash = store.trashDocs()
        const bytes = store.cloud ? store.storageBytes() : usedBytes(docs.concat(trash))
        const account = store.cloud && store.account ? store.account() : null
        this.setData({
          failed: false, trash: trash.length, visits: store.listVisits().length,
          saved: docs.filter(d => d.status === 'ok').length,
          pending: docs.filter(d => d.status === 'todo').length,
          size: formatBytes(bytes),
          storageLimit: account ? formatBytes(account.quota) : storageLimit,
          member: Boolean(account && account.member),
          cloud: Boolean(store.cloud)
        })
      } catch (_) { this.setData({ failed: true }) }
    })
  },
  queue(e) {
    wx.navigateTo({ url: '/pages/queue/index?mode=' + e.currentTarget.dataset.mode })
  },
  space() {
    wx.navigateTo({ url: '/pages/space/index' })
  }
})
