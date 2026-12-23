const store = require('./store')
let skipLegacy = false

async function openTab(page, render) {
  if (!store.cloud) return render()
  page.renderArchive = render
  const request = page.loadingArchive = {}
  try {
    page.setData({ cloudStep: 'loading', cloudMessage: '加载中…', cloud: true })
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
      content: '选中的资料会自动上传并加密存储于个人云空间。新上传的图片和 PDF 原件会发送至第三方 AI 服务自动识别，识别结果自动填入待整理草稿，全文不存入档案，可手动修改或重新识别。移除的资料可在「最近删除」恢复或永久删除。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#007769'
    })
  },
  connect() {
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
