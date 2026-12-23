const store = require('./store')
const consentKey = 'anwen-cloud-consent-v1'
let skipLegacy = false

async function openTab(page, render) {
  if (!store.cloud) return render()
  page.renderArchive = render
  const request = page.loadingArchive = {}
  try {
    if (!wx.getStorageSync(consentKey)) {
      page.setData({ cloudStep: 'consent' })
      return
    }
    page.setData({ cloudStep: 'loading', cloudMessage: '加载中…' })
    const legacy = await store.refresh()
    if (request !== page.loadingArchive) return
    if (legacy && !skipLegacy) {
      page.setData({ cloudStep: 'legacy', legacy, cloudMessage: '' })
      return
    }
    render()
    page.setData({ cloudStep: '' })
  } catch (error) {
    if (request === page.loadingArchive) {
      page.setData({ cloudStep: 'error', cloudMessage: error.message || '无法读取档案，请重试。' })
    }
  }
}

const entry = {
  privacy() {
    wx.showModal({
      title: '隐私说明',
      content: '选中的资料会自动上传并加密存储于个人云空间。仅当你选择 AI 识别时，才会将当前图片发送至第三方 AI 服务，提取文字和资料字段。识别全文不存入档案。你可以直接手填，也可以在「最近删除」恢复或永久删除资料。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#007769'
    })
  },
  connect() {
    if (this.data.cloudStep === 'consent') {
      try { wx.setStorageSync(consentKey, true) } catch (_) {
        return wx.showToast({ icon: 'none', title: '无法保存选择，请重试' })
      }
    }
    return openTab(this, this.renderArchive)
  },
  skipMigration() {
    wx.showModal({
      title: '暂不迁移？',
      content: '本机档案仍保留。当前账号一旦写入新记录，就无法再整批导入旧档案。',
      confirmText: '继续',
      success: res => {
        if (!res.confirm) return
        skipLegacy = true
        this.renderArchive()
        this.setData({ cloudStep: '' })
      }
    })
  },
  async migrate() {
    if (this.data.cloudStep !== 'legacy') return
    this.setData({ cloudStep: 'loading', cloudMessage: '正在迁移，请保持小程序打开…' })
    try {
      await store.migrate((count, total) => {
        this.setData({ cloudMessage: '正在上传原件 ' + count + ' / ' + total + '，请保持小程序打开…' })
      })
      this.renderArchive()
      this.setData({ cloudStep: '' })
      wx.showToast({ title: '迁移完成' })
    } catch (error) {
      this.setData({ cloudStep: 'error', cloudMessage: (error.message || '迁移中断。') + '本机档案仍保留，请重新读取确认。' })
    }
  }
}

module.exports = { openTab, entry }
