const store = require('../../services/store')
const { usedBytes } = require('../../services/storage-limits')
const { plan, formatBytes, formatPrice } = require('../../services/plans')
const { onShareAppMessage } = require('../../services/share')

function formatDate(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  const pad = n => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

function viewModel(account, bytes) {
  const quota = account ? account.quota : plan.baseStorage
  const member = Boolean(account && account.member)
  const invites = (account && account.invites) || { done: 0, pending: 0, space: 0 }
  const offer = (account && account.offer) || plan.products.first
  const isFirstOffer = offer.id === plan.products.first.id
  const priceText = formatPrice(offer.price)
  const ratio = quota > 0 ? Math.min(100, Math.round((bytes / quota) * 100)) : 0
  return {
    usedText: formatBytes(bytes),
    quotaText: formatBytes(quota),
    percent: bytes > 0 ? Math.max(2, ratio) : 0,
    overQuota: bytes > quota,
    member,
    memberUntilText: member ? formatDate(account.memberUntil) : '',
    invited: Boolean(account && account.invited),
    invitePending: Boolean(account && account.invitePending),
    inviteDone: invites.done,
    invitePendingCount: invites.pending,
    spaceInvites: invites.space,
    earnedSpaceText: formatBytes(invites.space * plan.inviteBonus),
    spaceCapReached: invites.space >= plan.maxInvites,
    offerLabel: offer.label,
    offerPrice: priceText,
    isFirstOffer,
    purchasable: Boolean(account && account.purchasable),
    buyText: member ? '续费一年 ¥' + priceText : (isFirstOffer ? '首年 ¥' + priceText + ' 开通会员' : '¥' + priceText + ' / 年 开通会员')
  }
}

Page({
  onShareAppMessage,
  data: {
    loading: false,
    error: '',
    buying: false,
    baseText: formatBytes(plan.baseStorage),
    bonusText: formatBytes(plan.inviteBonus),
    inviteeBonusText: formatBytes(plan.inviteeBonus),
    maxInvites: plan.maxInvites,
    maxFreeText: formatBytes(plan.baseStorage + plan.maxInvites * plan.inviteBonus),
    memberSpaceText: formatBytes(plan.memberStorage),
    memberDays: plan.memberDays,
    renewPrice: formatPrice(plan.products.renew.price),
    ...viewModel(null, 0)
  },

  onShow() {
    return this.load()
  },

  async load() {
    if (!store.cloud) {
      const bytes = usedBytes(store.listDocs().concat(store.trashDocs()))
      this.setData({ loading: false, error: '', ...viewModel(null, bytes) })
      return
    }
    const cached = store.account && store.account()
    if (cached) {
      this.setData({ ...viewModel(cached, store.storageBytes()), error: '' })
    } else {
      this.setData({ loading: true, error: '' })
    }
    try {
      const next = await store.refreshAccount()
      const bytes = Number.isSafeInteger(next.storageBytes) ? next.storageBytes : store.storageBytes()
      this.setData({ loading: false, error: '', ...viewModel(next, bytes) })
    } catch (error) {
      this.setData({ loading: false, error: error.message || '未能读取空间信息，请稍后重试。' })
    }
  },

  async buy() {
    if (this.data.buying || !this.data.purchasable || !store.cloud) return
    this.setData({ buying: true })
    try {
      const next = await store.purchase()
      const bytes = Number.isSafeInteger(next.storageBytes) ? next.storageBytes : store.storageBytes()
      this.setData({ ...viewModel(next, bytes), error: '' })
      wx.showToast({ title: this.data.member ? '会员已生效' : '操作完成' })
    } catch (error) {
      if (error && error.code === 'CANCEL') {
        wx.showToast({ icon: 'none', title: '已取消支付' })
      } else if (error && error.code === 'PENDING') {
        wx.showModal({
          title: '正在开通会员',
          content: error.message,
          showCancel: false,
          confirmText: '刷新状态',
          confirmColor: '#007769',
          success: () => { this.load() }
        })
      } else {
        wx.showModal({
          title: '未能完成购买',
          content: (error && error.message) || '请稍后重试。',
          showCancel: false,
          confirmText: '知道了',
          confirmColor: '#007769'
        })
      }
    } finally {
      this.setData({ buying: false })
    }
  },

  terms() {
    wx.showModal({
      title: '会员与空间说明',
      content: '1. 会员有效期内空间升级为 ' + formatBytes(plan.memberStorage) + '，续费时长自动顺延。\n2. 会员到期后，原有资料不会被删除，可正常查看、导出和清理；若已用空间超过可用额度，需续费或清理后再上传新资料。\n3. 邀请获得的免费空间永久有效，会员到期后仍保留。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#007769'
    })
  }
})
