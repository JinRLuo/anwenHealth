const { isDate, today, withinVisit } = require('./dates')
const { docTypes, unspecified, nameKey, planVisit } = require('./archive')
const { checkUpload } = require('./storage-limits')
const sources = [
  { id: 'chat', label: '微信聊天', icon: 'messages-square' },
  { id: 'camera', label: '拍照', icon: 'camera' },
  { id: 'album', label: '相册', icon: 'image' }
]

// 只取临时文件本身，不把会话发送时间或照片时间写为资料日期。
function selectedFile(source, file) {
  const path = file && (file.path || file.tempFilePath)
  if (!path || file.size === 0) throw new Error('文件为空或已失效，请重新选择。')
  const name = file.name || ''
  const kind = file.type || file.fileType
  const pdf = source === 'chat' && /\.pdf$/i.test(name) && kind !== 'image'
  // Some clients omit fileType from chooseMedia, whose mediaType we constrain.
  const image = source !== 'chat' || kind === 'image' || /\.(jpe?g|png)$/i.test(name)
  if (kind === 'video' || (!pdf && !image)) {
    throw new Error('暂时只支持 PDF、JPG 和 PNG，请换一份资料。')
  }
  const bytes = Number(file.size) || 0
  checkUpload(bytes)
  return {
    path, name, pdf,
    title: name || '照片',
    sizeText: !bytes ? '' : bytes >= 1048576
      ? (bytes / 1048576).toFixed(1) + ' MB'
      : Math.ceil(bytes / 1024) + ' KB'
  }
}

function choose(source) {
  return new Promise((resolve, reject) => {
    const isChat = source === 'chat'
    const options = isChat
      ? { type: 'all' }
      : { sourceType: [source], mediaType: ['image'], sizeType: ['original'] }
    const picker = isChat ? 'chooseMessageFile' : 'chooseMedia'
    if (!wx[picker]) return reject(new Error('当前微信不支持该方式，请更新微信或换一种方式。'))
    wx[picker]({
      ...options,
      count: 1,
      success(result) {
        try {
          resolve(selectedFile(source, result.tempFiles && result.tempFiles[0]))
        } catch (error) {
          reject(error)
        }
      },
      fail(error) {
        if (/cancel/i.test(error.errMsg || '')) return resolve(null)
        reject(new Error('未能选择资料，请检查微信权限和来源文件后重试。'))
      }
    })
  })
}

function preview(file) {
  return new Promise((resolve, reject) => {
    const handlers = {
      success: resolve,
      fail: () => reject(new Error('预览失败，请确认文件可读后重新选择。'))
    }
    if (file.pdf) {
      wx.openDocument({ filePath: file.path, fileType: 'pdf', showMenu: false, ...handlers })
    } else {
      wx.previewImage({ current: file.path, urls: [file.path], showmenu: false, ...handlers })
    }
  })
}

function visitLabel(visit) {
  const date = visit.kind === '住院'
    ? visit.start + (visit.end ? ' 至 ' + visit.end : ' 至今')
    : [visit.start, visit.time].filter(Boolean).join(' ')
  return [date, visit.kind, visit.org, visit.dept].filter(Boolean).join(' · ')
}

function visitOptions(visits) {
  return ['暂不关联', '自动匹配或新建', ...visits.map(visitLabel)]
}

function reviewContext(form, visits, visitMode = '') {
  const auto = visitMode === 'auto'
  const plan = auto || (!form.visitId && !visitMode) ? planVisit(form, visits) : {}
  const selected = auto ? plan.match : visits.find(v => v.id === form.visitId)
  const create = auto && plan.create
  const org = nameKey(form.org)
  const mismatch = selected && ((org && nameKey(selected.org) !== org) ||
    (form.date && !withinVisit(selected, form.date)))
  const candidate = !auto && plan.match
  return {
    visitMode, visitId: selected ? selected.id : '',
    visitIndex: auto ? 1 : selected ? visits.indexOf(selected) + 2 : 0,
    visitText: selected || create ? visitLabel(selected || create) : '暂不关联',
    willCreate: !!create,
    mismatch: !!mismatch,
    candidate: candidate ? visitLabel(candidate) : '',
    candidateId: candidate ? candidate.id : '',
    multiple: !!plan.multiple
  }
}

// 只接受五个资料字段。就诊 ID 由档案匹配或用户指定，不接受模型返回的 ID。
function suggestions(fields) {
  const names = { title: '资料名称', type: '资料类型', date: '资料日期', org: '医院或机构', dept: '科室或检查名' }
  const items = []
  for (const key of Object.keys(names)) {
    const value = typeof fields[key] === 'string' ? fields[key].trim() : ''
    if (!value || value === unspecified || value.length > 100) continue
    if (key === 'date' && (!isDate(value) || value > today())) continue
    if (key === 'type' && !docTypes.includes(value)) continue
    items.push({ key, name: names[key], value })
  }
  return items
}

module.exports = {
  sources, choose, preview, visitLabel, visitOptions, docTypes, unspecified, reviewContext, suggestions
}
