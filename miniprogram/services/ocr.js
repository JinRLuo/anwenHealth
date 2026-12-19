const { isDate } = require('./dates')

const heading = /^[\u3400-\u9fffA-Za-z0-9（）()· ]{0,30}(?:报告单?|病历|入院记录|出院小结|出院记录|处方笺?|结算单|发票|费用明细清单|费用清单|收费清单)$/
const institution = /^(?:(?:医院名称|医疗机构|医院|机构)[：:\s]+)?([\u3400-\u9fffA-Za-z0-9（）()·]{2,34}(?:医院|卫生服务中心|体检中心|门诊部))\s*(.*)$/

// 微信有时把整张单据放在同一段里。只对解析副本拆分标签，核对页保留原文。
function blocks(text) {
  const labels = /(?:姓\s*名|性\s*别|年\s*龄|床\s*号|病历号|门诊号|流水号|标本条码|诊\s*断|医生|医师|医院名称|医疗机构|资料名称|报告名称|(?:申请|送检|就诊)?科\s*[室别]|(?:报\s*告|出具|开具|签发|处方|就\s*诊|打印|出生|采样|接收|申请|入院|出院)\s*(?:日\s*期|时\s*间))(?=[：:\s])/g
  return text.replace(/[\u200b\ufeff]/g, '')
    .replace(labels, label => '\n' + label.replace(/\s/g, ''))
    .replace(/(清单|结算单|发票)\s*日\s*期[：:]/g, '$1\n日期：')
    .split(/[\r\n\t|｜;；]+/).map(line => line.trim()).filter(Boolean)
}

// 标签和日期可能是相邻的两个识别块。优先使用出具日期，报告不借用就诊或采样时间。
function documentDate(lines, fields) {
  const issue = new Set()
  const fallback = new Set()
  const outpatient = fields.type === '处方' || /(?:门急诊|门诊|急诊)病历$/.test(fields.title || '')
  const billing = fields.type === '票据'
  const text = lines.join('\n')
  const pattern = /(?:(报告|出具|开具|签发|处方|就诊)\s*(?:日\s*期|时\s*间)|^日\s*期)[：:\s]*(\d{4})\s*[-年./]\s*(\d{1,2})\s*[-月./]\s*(\d{1,2})(?!\d)/gm
  let match
  while ((match = pattern.exec(text))) {
    const [, label, year, month, day] = match
    if (label === '就诊' && !outpatient) continue
    if (label === '处方' && fields.type !== '处方') continue
    if (!label && (!billing || /(?:打印|出生|入院|出院)\s*$/.test(text.slice(0, match.index)))) continue
    const date = [year, ('0' + month).slice(-2), ('0' + day).slice(-2)].join('-')
    const dates = !label || label === '就诊' ? fallback : issue
    if (isDate(date)) dates.add(date)
  }
  const dates = issue.size ? issue : fallback
  if (dates.size === 1) return Array.from(dates)[0]
}

// OCR 可能先输出表格中的一列标签，再输出对应的值。只接受附近唯一的科室名称。
function department(lines) {
  const direct = new Set()
  const candidates = new Set()
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/科\s*[室别](?:[：:\s]+|$)([\u3400-\u9fffA-Za-z0-9（）()]*)/)
    if (!match) continue
    if (match[1].length >= 2 && match[1].length <= 24) direct.add(match[1])
    if (match[1]) continue
    for (const item of lines.slice(i + 1, i + 9)) {
      if (/^[\u3400-\u9fffA-Za-z0-9（）()]{1,21}(?:科|门诊|病区|中心)$/.test(item)) candidates.add(item)
    }
  }
  if (direct.size) return direct.size === 1 ? Array.from(direct)[0] : undefined
  if (candidates.size === 1) return Array.from(candidates)[0]
}

function suggest(text) {
  const fields = {}
  const lines = blocks(text)
  const orgs = new Set()
  const titles = new Set()
  for (const line of lines) {
    const header = line.replace(/^[◎●○★※\s]+/, '').replace(/([\u3400-\u9fff]) +(?=[\u3400-\u9fff])/g, '$1')
    const org = header.match(institution)
    const title = (org ? org[2] : header).replace(/^(?:资料名称|报告名称)[：:]\s*/, '')
    if (org && (!title || heading.test(title))) orgs.add(org[1])
    if (heading.test(title)) titles.add(title)
  }
  if (orgs.size === 1) fields.org = Array.from(orgs)[0]
  if (titles.size === 1) fields.title = Array.from(titles)[0]
  if (fields.title) {
    const kinds = [
      [/病历|入院记录|出院小结|出院记录/, '病历'],
      [/结算单|发票|费用明细清单|费用清单|收费清单/, '票据'], [/处方/, '处方'],
      [/检验|化验|血常规|尿常规/, '检验'], [/检查|影像|心电图|超声|病理/, '检查']
    ]
    const kind = kinds.find(item => item[0].test(fields.title))
    if (kind) fields.type = kind[1]
  }
  const dept = department(lines)
  const date = documentDate(lines, fields)
  if (dept) fields.dept = dept
  if (date) fields.date = date
  return fields
}

const pending = new WeakMap()
const unavailable = '当前设备无法使用微信图片识别，可对照原件手动填写。'
const maxEdge = 1536
const timeoutMs = 8000

function cancel(page) {
  const stop = pending.get(page)
  if (stop) stop()
}

// 参照微信静态图片示例，仅在等待结果期间取帧。没有帧接口的客户端仍可直接回传文字。
function watchFrames(session, node) {
  if (!session.requestAnimationFrame || !session.getVKFrame) return
  let id, stopped = false, last = 0
  function tick() {
    if (stopped) return
    try {
      const now = Date.now()
      if (now - last >= 100) {
        last = now
        session.getVKFrame(node.width, node.height)
      }
      if (!stopped) id = session.requestAnimationFrame(tick)
    } catch (_) {}
  }
  try { id = session.requestAnimationFrame(tick) } catch (_) { return }
  return () => {
    stopped = true
    try { session.cancelAnimationFrame(id) } catch (_) {}
  }
}

async function recognize(path, page, onStage = () => {}) {
  if (!wx.createVKSession || !wx.createOffscreenCanvas || !page) {
    throw new Error(unavailable)
  }
  cancel(page)
  let session, canvas, image, stopFrames
  function releaseImage() {
    if (image) {
      try { image.onload = image.onerror = null } catch (_) {}
      image = null
    }
    if (canvas) {
      try { canvas.width = canvas.height = 1 } catch (_) {}
      canvas = null
    }
  }

  const result = new Promise((resolve, reject) => {
    let node, pixels, started = false, submitted = false
    let complete = false
    let stage = '启动微信识别'
    const timeout = setTimeout(() => finish(stage + '超时，可重试或手动填写。'), timeoutMs)

    function finish(message, text) {
      if (complete) return
      complete = true
      clearTimeout(timeout)
      pending.delete(page)
      if (stopFrames) stopFrames()
      if (message) reject(new Error(message))
      else resolve(text)
    }

    function safe(fn) {
      return value => {
        if (complete) return
        try { fn(value) } catch (_) { finish(unavailable) }
      }
    }

    pending.set(page, () => finish('已停止识别。'))
    function runWhenReady() {
      if (!started || submitted) return
      if (!pixels) {
        stage = '处理图片'
        return onStage(stage)
      }
      submitted = true
      stage = '识别文字'
      onStage(stage)
      session.on('updateAnchors', safe(anchors => {
        const text = anchors.map(item => item.text || '').join('\n').trim()
        if (!text) return finish('未识别到文字，请换一张清晰图片或手动填写。')
        finish(null, text)
      }))
      session.runOCR(pixels)
      if (!complete) stopFrames = watchFrames(session, node)
    }

    const failedImage = () => finish('无法读取图片，可对照原件手动填写。')
    const getPixels = safe(info => {
      if (!info.width || !info.height) return failedImage()
      const ratio = Math.min(1, maxEdge / Math.max(info.width, info.height))
      const width = Math.max(1, Math.round(info.width * ratio))
      const height = Math.max(1, Math.round(info.height * ratio))
      canvas = wx.createOffscreenCanvas({ type: '2d', width, height })
      const context = canvas.getContext('2d')
      image = canvas.createImage()
      image.onerror = failedImage
      image.onload = safe(() => {
        context.drawImage(image, 0, 0, width, height)
        pixels = { frameBuffer: context.getImageData(0, 0, width, height).data.buffer, width, height }
        releaseImage()
        runWhenReady()
      })
      image.src = path
    })

    const start = safe(results => {
      node = results && results[0] && results[0].node
      const gl = node && node.getContext('webgl')
      if (!gl) return finish('当前环境无法初始化画布，可对照原件手动填写。')
      session = wx.createVKSession({ version: 'v1', track: { OCR: { mode: 2 } }, gl })
      if (!session || typeof session.runOCR !== 'function') return finish('当前微信不支持静态图片识别，请手动填写。')
      session.start(safe(error => {
        if (error) return finish('图片识别未能启动，可稍后重试或手动填写。')
        started = true
        runWhenReady()
      }))
    })
    safe(() => {
      onStage(stage)
      wx.createSelectorQuery().select('#ocrGL').node().exec(start)
      // 解码与启动并行，二者都就绪后只提交一次。
      if (!complete) wx.getImageInfo({ src: path, success: getPixels, fail: failedImage })
    })()
  })

  // 先退出微信的原生回调，再销毁会话。解析异常也能正常结束页面的等待。
  try {
    const text = await result
    return { text, fields: suggest(text) }
  } finally {
    releaseImage()
    if (session) {
      try { session.stop() } catch (_) {}
      try { session.destroy() } catch (_) {}
    }
  }
}

module.exports = { recognize, cancel, suggest }
