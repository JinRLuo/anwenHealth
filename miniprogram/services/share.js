const store = require('./store')
const { plan, formatBytes } = require('./plans')
const title = '健康档案管家｜按就诊时间整理病历和报告'
const inviteTitle = '送你 ' + formatBytes(plan.inviteeBonus) + ' 空间｜健康档案管家'

// 微信默认转发当前路径和截图。普通转发只发送固定的首页卡片，不读取页面数据或参数；
// 仅当用户在云空间页主动点邀请按钮时，才在首页路径后附带公开的邀请码。
function onShareAppMessage(res) {
  const imageUrl = store.cloud ? '/assets/share-icon.jpg' : '/assets/share-card.jpg'
  const wantInvite = res && res.from === 'button' && res.target && res.target.dataset && res.target.dataset.invite
  const account = wantInvite && store.account ? store.account() : null
  if (account && account.inviteCode) {
    return { title: inviteTitle, path: '/pages/home/index?invite=' + account.inviteCode, imageUrl }
  }
  return { title, path: '/pages/home/index', imageUrl }
}

// 朋友圈保留发起分享的页面路径，只在首页注册。
function onShareTimeline() {
  return { title, query: '', imageUrl: '/assets/share-icon.jpg' }
}

module.exports = { onShareAppMessage, onShareTimeline }
