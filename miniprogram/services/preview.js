const store = require('./store')

function open(doc) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('无法打开原件，请确认文件存在、可读且未加密。'))
    if (!doc || doc.status === 'trash') return fail()
    let path
    try { path = store.pathFor(doc) } catch (_) { return fail() }
    if (doc.ext === 'pdf') {
      wx.openDocument({ filePath: path, fileType: 'pdf', showMenu: false, success: resolve, fail })
    } else {
      wx.previewImage({ current: path, urls: [path], showmenu: false, success: resolve, fail })
    }
  })
}

module.exports = { open }
