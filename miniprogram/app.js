const store = require('./services/store')
const { saveInvite } = require('./services/remote')

App({
  globalData: {
    archiveIntent: '',
    timelinePreview: false
  },
  onLaunch(options) {
    store.useServer()
    if (options && options.scene !== 1154 && options.query && options.query.invite) {
      saveInvite(options.query.invite)
    }
  },
  onShow(options) {
    const { scene, query } = options || {}
    // 朋友圈单页模式仅展示小程序介绍，不访问档案。
    this.globalData.timelinePreview = scene === 1154
    if (scene !== 1154 && query && query.invite) saveInvite(query.invite)
  }
})
