// 按原件的字节数计算空间，客户端和上传服务共用同一套上限。
// 账号的总空间随邀请和会员变化，默认值和计算规则见 plans.js。
const { plan, MB, formatBytes } = require('./plans')
const maxFile = 10 * MB
const maxStorage = plan.baseStorage
const fileLimit = maxFile / MB + ' MB'
const storageLimit = formatBytes(maxStorage)
const fileTooLarge = '单个文件不能超过 ' + fileLimit + '，请重新选择。'

function storageFullFor(limit) {
  return '上传后将超过 ' + formatBytes(limit) + ' 空间上限，请先清理「最近删除」，或在「我的 → 云空间」邀请好友或开通会员扩容。'
}
const storageFull = storageFullFor(maxStorage)

function usedBytes(docs) {
  return docs.reduce((sum, doc) => sum + doc.size, 0)
}

function limitError(message) {
  return Object.assign(new Error(message), { code: 'UPLOAD_LIMIT' })
}

function checkUpload(size, used = 0, limit = maxStorage) {
  if (size > maxFile) throw limitError(fileTooLarge)
  if (used + size > limit) throw limitError(storageFullFor(limit))
}

module.exports = {
  maxFile, maxStorage, fileLimit, storageLimit, fileTooLarge, storageFull, storageFullFor,
  usedBytes, checkUpload, limitError
}
