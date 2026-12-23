const store = require('./store')
const recognitionKey = 'anwen-auto-recognition'
let skipLegacy = false

function autoRecognitionEnabled() {
  if (!store.cloud) return false
  try {
    // 新安装默认自动识别，升级保留用户主动选择的手动模式。
    const preference = wx.getStorageSync(recognitionKey) ||
      wx.getStorageSync('anwen-cloud-consent-v3') || wx.getStorageSync('anwen-cloud-consent-v2')
    return preference !== 'manual'
  } catch (_) { return false }
}

function savePreference(enabled) {
  try {
    wx.setStorageSync(recognitionKey, enabled ? 'auto' : 'manual')
    return true
  } catch (_) {
    wx.showToast({ icon: 'none', title: '无法保存选择，请重试' })
    return false
  }
}

async function openTab(page, render) {
  if (!store.cloud) return render()
  page.renderArchive = render
  const request = page.loadingArchive = {}
  try {
    page.setData({ cloudStep: 'loading', cloudMessage: '加载中…', autoRecognition: autoRecognitionEnabled() })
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
      content: '选中的资料会自动上传并加密存储于个人云空间。默认开启自动识别，新上传的图片和 PDF 原件会发送至第三方 AI 服务，识别结果自动填入待整理草稿，全文不存入档案。可在「我的」关闭，之后可手填或单独识别。移除的资料可在「最近删除」恢复或永久删除。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#007769'
    })
  },
  connect() {
    return openTab(this, this.renderArchive)
  },
  changeRecognition(event) {
    const enabled = event.detail.value
    this.setData({ autoRecognition: savePreference(enabled) ? enabled : !enabled })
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

module.exports = { openTab, entry, autoRecognitionEnabled }
