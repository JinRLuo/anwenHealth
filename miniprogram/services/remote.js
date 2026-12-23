const { createArchive, recognizedFields } = require('./archive')
const files = require('./local-files')
const { checkUpload, usedBytes, limitError } = require('./storage-limits')

const inviteKey = 'anwen-invite-v1'
const invitePattern = /^[A-HJ-NP-Z2-9]{8}$/

function saveInvite(code) {
  if (typeof code !== 'string') return false
  const normalized = code.trim().toUpperCase()
  if (!invitePattern.test(normalized)) return false
  try {
    wx.setStorageSync(inviteKey, normalized)
    return true
  } catch (_) { return false }
}
const origins = {
  api: 'https://anwen-api.piuiq.com',
  upload: 'https://anwen-upload.piuiq.com'
}
const networkError = '无法连接档案服务，请检查网络后重试。'

// Native errors may contain a URL or a local path. Only show known failure categories.
function failureMessage(method, error) {
  const message = error && error.errMsg || ''
  if (method === 'login') return '微信登录失败，请检查网络后重试。'
  if (/not in (?:the )?domain list|不在.*合法域名/i.test(message)) {
    return '微信已拦截连接，请联系管理员检查小程序的 ' + method + ' 合法域名。'
  }
  if (/timeout|timed out|超时/i.test(message)) return '连接档案服务超时，请稍后重试。'
  if (/\b(?:ssl|tls)\b|certificate|err_(?:ssl|cert)_|证书/i.test(message)) {
    return '无法与档案服务建立安全连接，请检查设备时间或联系管理员。'
  }
  return networkError
}

function call(method, options, job) {
  return new Promise((resolve, reject) => {
    const fail = error => reject(new Error(failureMessage(method, error)))
    if (job && job.cancelled) return fail()
    // wx.uploadFile must supply its own multipart boundary.
    const header = method === 'request'
      ? { 'Content-Type': 'application/json', ...options.header }
      : options.header
    const task = wx[method]({ ...options, ...(header ? { header } : {}), success: resolve, fail })
    if (job) job.task = task
  })
}

function response(res) {
  let data = res.data
  if (typeof data === 'string') {
    try { data = JSON.parse(data) } catch (_) { data = null }
  }
  if (res.statusCode === 413) throw limitError(data && data.error || '文件或请求过大。')
  if (res.statusCode < 200 || res.statusCode >= 300 || !data) {
    throw new Error(data && data.error || networkError)
  }
  return data
}

function remoteStore() {
  let session, signingIn, state, migration, info
  let queue = Promise.resolve()
  function serial(action) {
    const task = queue.then(action)
    queue = task.catch(() => {})
    return task
  }

  async function login() {
    const { code } = await call('login', { timeout: 10000 })
    if (!code) throw new Error('微信登录失败，请重试。')
    // 通过邀请卡片打开时携带邀请码，服务端只对全新账号生效。
    let invite = ''
    try {
      const saved = wx.getStorageSync(inviteKey)
      if (typeof saved === 'string') invite = saved
    } catch (_) {}
    const next = response(await call('request', {
      url: origins.api + '/v1/login', method: 'POST', data: invite ? { code, invite } : { code }, timeout: 15000
    }))
    if (!next.token || !next.account) throw new Error(networkError)
    if (session && session.account !== next.account) {
      state = null
      throw new Error('微信账号已变化，请关闭小程序后重新打开。')
    }
    session = next
    if (invite) try { wx.removeStorageSync(inviteKey) } catch (_) {}
  }

  async function send(method, path, options, job) {
    let renewed = false, busy = 0
    while (true) {
      if (job && job.cancelled) throw new Error('识别已停止。')
      if (!session || !session.token) {
        if (!signingIn) signingIn = login().finally(() => { signingIn = null })
        await signingIn
      }
      const token = session.token
      const origin = (method === 'uploadFile' || method === 'downloadFile') ? origins.upload : origins.api
      const res = await call(method, {
        url: origin + path, timeout: 15000, ...options,
        header: { ...options.header, Authorization: 'Bearer ' + token }
      }, job)
      if (res.statusCode === 401 && !renewed) {
        renewed = true
        if (session.token === token) session.token = ''
        continue
      }
      // A rejected upload has no ticket. Never replay a write after a network timeout.
      if (res.statusCode === 429 && busy < 2 &&
          (method === 'uploadFile' || method === 'downloadFile' || options.method === 'GET')) {
        busy++
        await new Promise(resolve => setTimeout(resolve, 1200 * busy + Math.random() * 800))
        continue
      }
      if (method === 'downloadFile' && res.statusCode === 200 && res.tempFilePath) return res.tempFilePath
      return response(res)
    }
  }

  function load() {
    if (!state) throw new Error('请返回首页重新读取档案。')
    return state
  }

  function accept(next) {
    if (!next || !Array.isArray(next.docs) || !Array.isArray(next.visits) ||
        !Number.isSafeInteger(next.revision)) throw new Error(networkError)
    state = next
    if (next.account) info = next.account
  }

  function quota() {
    return info && Number.isSafeInteger(info.quota) ? info.quota : undefined
  }

  async function refreshAccount() {
    const next = await send('request', '/v1/account', { method: 'GET' })
    if (!next || !Number.isSafeInteger(next.quota)) throw new Error(networkError)
    info = next
    if (state && Number.isSafeInteger(next.storageBytes)) state = { ...state, storageBytes: next.storageBytes }
    return next
  }

  function pay(params) {
    return new Promise((resolve, reject) => {
      if (typeof wx.requestVirtualPayment !== 'function') {
        return reject(new Error('当前微信版本暂不支持购买，请升级微信后重试。'))
      }
      const { mode, signData, paySig, signature } = params
      wx.requestVirtualPayment({
        mode, signData, paySig, signature, success: resolve,
        fail(error) {
          const message = error && error.errMsg || ''
          if (/cancel/i.test(message) || error && error.errCode === -2) {
            return reject(Object.assign(new Error('已取消支付。'), { code: 'CANCEL' }))
          }
          const code = error && error.errCode ? '（' + error.errCode + '）' : ''
          reject(new Error('支付未完成' + code + '，请稍后重试。'))
        }
      })
    })
  }

  async function purchase() {
    // 支付签名使用最新的 session_key，购买前重新登录一次。
    if (!signingIn) signingIn = login().finally(() => { signingIn = null })
    await signingIn
    const before = (await refreshAccount()).memberUntil
    await pay(await send('request', '/v1/membership/order', { method: 'POST', data: {} }))
    // 微信异步推送发货结果，短时间内轮询会员状态。
    for (let attempt = 0; attempt < 8; attempt++) {
      const next = await refreshAccount()
      if (next.memberUntil > before) return next
      await new Promise(resolve => setTimeout(resolve, 1500))
    }
    throw Object.assign(new Error('支付已完成，会员正在开通，请稍后刷新查看。'), { code: 'PENDING' })
  }

  function refresh() {
    return serial(async () => {
      // Background OCR enriches a draft without changing the user's revision.
      const canReuse = session && session.conditionalArchive && state && !state.docs.some(doc => doc.ocrTask)
      const header = canReuse ? { 'X-Anwen-Revision': String(state.revision) } : {}
      const next = await send('request', '/v1/archive', { method: 'GET', header })
      if (next.unchanged) {
        if (!canReuse || next.revision !== state.revision) throw new Error(networkError)
        accept({ ...state, storageBytes: next.storageBytes, account: next.account })
      } else accept(next)
      migration = null
      if (state.revision !== 1) return
      let local
      try { local = files.load(true) } catch (_) { return { unreadable: true } }
      if (local && (local.docs.length || local.visits.length)) {
        migration = local
        return { visits: local.visits.length, docs: local.docs.length }
      }
    })
  }

  async function commit(action, input) {
    const { result, state: next, account: nextAccount } = await send('request', '/v1/archive', {
      method: 'POST', data: { revision: load().revision, action, input }
    })
    accept(next)
    if (nextAccount) info = nextAccount
    return result
  }

  async function stage(path, expected) {
    const { ext, size } = files.inspect(path)
    // Only pre-check committed originals here. Temporary reservations can expire
    // between refreshes and are counted atomically by the server.
    checkUpload(size, usedBytes(load().docs), quota())
    if (expected && (ext !== expected.ext || size !== expected.size)) throw new Error('本机原件与记录不符。')
    const file = await send('uploadFile', '/v1/upload', { name: 'file', filePath: path, timeout: 120000 })
    if (file.size !== size || file.ext !== ext || !file.ticket) throw new Error('原件上传校验失败，请重新选择。')
    return file.ticket
  }

  const archive = createArchive({ load })
  const write = (action, input) => serial(() => commit(action, input))
  const taskPath = (id, task) => '/v1/ocr/' + id + '?task=' + encodeURIComponent(task)

  async function pollRecognition(id, job) {
    const path = taskPath(id, job.taskId)
    for (let attempt = 0; attempt < 90 && !job.cancelled; attempt++) {
      const result = await send('request', path, { method: 'GET' }, job)
      if (result.phase === 'done') return result
      if (result.phase !== 'queued' && result.phase !== 'running') {
        throw new Error(result.error || '识别未完成，请重试或手动填写。')
      }
      await new Promise(resolve => setTimeout(resolve, attempt < 5 ? 2000 : 5000))
    }
    throw new Error(job.cancelled ? '识别已停止。' : '后台仍在识别，请稍后到待整理查看。')
  }

  return {
    cloud: true, refresh, refreshAccount, purchase,
    supportsBackgroundOcr: () => Boolean(session && session.asyncOcr),
    async cancelOcr(id, task) {
      if (!task) return
      await send('request', taskPath(id, task), { method: 'DELETE' })
      const doc = state && state.docs.find(item => item.id === id)
      if (doc && doc.ocrTask === task) delete doc.ocrTask
    },
    account: () => info || null,
    storageBytes() {
      const { docs, storageBytes } = load()
      return Number.isSafeInteger(storageBytes) ? storageBytes : usedBytes(docs)
    },
    listVisits: archive.listVisits, listDocs: archive.listDocs, trashDocs: archive.trashDocs,
    getDoc: archive.getDoc, getVisit: archive.getVisit,
    saveVisit: visit => write('saveVisit', visit),
    removeVisit: (id, docs) => write('removeVisit', docs ? { id, docs } : id),
    saveDoc: doc => write('saveDoc', doc),
    bindDocs: (visitId, ids) => write('bindDocs', { visitId, ids }),
    removeDoc: id => write('removeDoc', id),
    restoreDoc: id => write('restoreDoc', id),
    purgeDoc: id => write('purgeDoc', id),
    importFile({ path, name, source, visitId, autoOcr }) {
      return serial(async () => {
        load()
        if (visitId) archive.requireVisit(visitId)
        const ticket = await stage(path)
        const input = { ticket, name, source, visitId }
        if (autoOcr && session.asyncOcr) input.autoOcr = 'qwen'
        return commit('importFile', input)
      })
    },
    migrate(progress) {
      return serial(async () => {
        if (!migration || load().revision !== 1) throw new Error('请重新读取档案后再迁移。')
        // Reject an oversized batch before staging even the first file.
        let total = 0
        for (const doc of migration.docs) {
          checkUpload(doc.size, total, quota())
          total += doc.size
        }
        const docs = []
        for (const doc of migration.docs) {
          progress(docs.length + 1, migration.docs.length)
          const ticket = await stage(files.pathFor(doc), doc)
          docs.push({ ...doc, ticket })
        }
        await commit('migrate', { visits: migration.visits, docs })
        migration = null
      })
    },
    pathFor() { return '' },
    async download(doc) {
      if (!archive.getDoc(doc.id)) throw new Error('资料已移除。')
      const path = await send('downloadFile', '/v1/original/' + doc.id, { timeout: 60000 })
      const file = files.inspect(path)
      if (file.size !== doc.size || file.ext !== doc.ext) throw new Error('原件下载校验失败，请重试。')
      return path
    },
    async recognize(id, job = {}) {
      if (!archive.getDoc(id)) throw new Error('资料已移除。')
      if (job.cancelled) throw new Error('识别已停止。')
      const { text, fields } = job.taskId ? await pollRecognition(id, job) :
        await send('request', '/v1/ocr/' + id + '?provider=qwen', { method: 'POST', timeout: 60000 }, job)
      if (job.cancelled || !archive.getDoc(id)) throw new Error('识别已停止。')
      if (typeof text !== 'string' || (!text.trim() && !(job.taskId && Object.keys(recognizedFields(fields)).length))) {
        throw new Error('未识别到文字，请手动填写。')
      }
      return { text, fields: recognizedFields(fields) }
    }
  }
}

module.exports = { remoteStore, origins, saveInvite, inviteKey }
