// 云空间、邀请与会员的数值。客户端展示和服务端计算共用这一份，修改后两端同时生效。
// 测算依据见 docs/miniprogram/membership.md。
const MB = 1024 * 1024
const GB = 1024 * MB
const day = 86400000

const plan = {
  baseStorage: 500 * MB, // z：默认空间
  inviteBonus: 200 * MB, // t：每成功邀请一位新用户增加的空间
  maxInvites: 10, // n：空间奖励最多次数
  inviteeBonus: 200 * MB, // 被邀请的新用户也获得一次空间，奖励不只给分享人
  memberStorage: 20 * GB, // y：会员空间
  memberDays: 365,
  // 道具 ID 和价格须与小程序后台「虚拟支付 → 道具管理」完全一致，单位为分
  products: {
    first: { id: 'anwen_vip_year_first', price: 3000, label: '首年' },
    renew: { id: 'anwen_vip_year', price: 4800, label: '续费' }
  }
}

function formatBytes(bytes) {
  if (bytes >= GB) return +(bytes / GB).toFixed(1) + ' GB'
  if (bytes >= MB || bytes === 0) return +(bytes / MB).toFixed(1) + ' MB'
  return Math.ceil(bytes / 1024) + ' KB'
}

function formatPrice(cents) {
  return (cents / 100).toFixed(cents % 100 ? 2 : 0)
}

// spaceInvites 是计入空间奖励的成功邀请数，invited 表示本人由他人邀请注册。
function quotaFor({ member = false, spaceInvites = 0, invited = false } = {}) {
  const free = plan.baseStorage + Math.min(spaceInvites, plan.maxInvites) * plan.inviteBonus +
    (invited ? plan.inviteeBonus : 0)
  return member ? Math.max(plan.memberStorage, free) : free
}

module.exports = { plan, MB, GB, day, formatBytes, formatPrice, quotaFor }
