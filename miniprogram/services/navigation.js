// Reuse an existing detail page when following document ↔ visit links.
function showDetail(pageName, id, replace = false) {
  const route = 'pages/' + pageName + '/index'
  const pages = getCurrentPages()
  const previous = pages.findIndex(page => page.route === route && page.options && page.options.id === id)
  if (previous >= 0) {
    const delta = pages.length - previous - 1
    if (delta) wx.navigateBack({ delta })
    return
  }
  const url = '/' + route + '?id=' + encodeURIComponent(id)
  if (replace || pages.length >= 9) wx.redirectTo({ url })
  else wx.navigateTo({ url })
}

function notify(error) {
  wx.showModal({
    title: '操作未完成',
    content: error && error.message || '请稍后重试。',
    showCancel: false
  })
}

module.exports = { showDetail, notify }
