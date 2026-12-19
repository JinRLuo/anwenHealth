const { test } = require('node:test')
const assert = require('node:assert/strict')
const { suggest, recognize, cancel } = require('../../miniprogram/services/ocr')

const sample = '安和市第一医院\n病理检查报告\n出生日期：1985年5月21日\n申请科室：消化内科\n报告日期：2026年12月4日'

test('仅从原文中提取明确的候选字段，忽略生日、入院日和矛盾的报告日期', () => {
  assert.deepEqual(suggest(sample), {
    org: '安和市第一医院', title: '病理检查报告', dept: '消化内科', type: '检查', date: '2026-12-04'
  })
  assert.equal(suggest(sample + '\n出具日期 2026-12-05').date, undefined)
  assert.deepEqual(suggest('出生日期 1995-01-01\n入院日期 2026-12-01\n报告日期 2026-02-29'), {})
})

// 仅保留纸质单据的布局特征，使用虚构的医院、科室、日期，不存储原图或全文。
const org = '安和大学附属第三医院'
const dept = '示例内科门诊'
const date = '2025-04-09'
const layouts = [
  ['处方笺', '处方', '就诊日期：2025. 04. 09\n科别：' + dept + '\n打印日期：2025-04-11'],
  ['门急诊医药费用明细清单', '票据', '日\n期：2025-04-09\n化验费\n打印时间：2025-04-11'],
  [' 门诊病历', '病历', '就诊时间：2025-04-09 10:30  就诊科室：' + dept + '\n检验：示例项目'],
  ['检验报告单', '检验', '科 室：\n年龄：\n床号：\n诊断：\n' + dept + '\n申请时间：2025-04-08\n报告时间：2025-04-09 16:30'],
  ['检验报告单', '检验', '科室：\n' + dept + '\n采样时间：2025-04-08\n接收时间：\n2025-04-08\n报告时间：\n2025-04-09 17:00'],
  ['检验报告单', '检验', '科室：' + dept + '\n采样时间：2025-04-08\n报告时间： 2025-04-09 17:10\n申请项目：示例项目']
]
for (const [i, [title, type, body]] of layouts.entries()) {
  test('纸质单据版式 ' + (i + 1) + ' · ' + title.trim(), () => {
    const expected = { org, title: title.trim(), type, date }
    if (type !== '票据') expected.dept = dept
    assert.deepEqual(suggest(org + title + '\n' + body), expected)
  })
}

test('无明确标签的日期和多个科室不猜测，处方优先使用明确的开具日期', () => {
  const report = suggest('检验报告单\n科室：\n内科\n外科\n就诊时间：2025-04-08\n报告时间：\n采样时间：2025-04-08')
  assert.deepEqual(report, { title: '检验报告单', type: '检验' })
  assert.equal(suggest('处方笺\n就诊日期：2025-04-09\n开具日期：2025-04-10').date, '2025-04-10')
  assert.equal(suggest('门诊病历\n就诊日期：2025-04-09 就诊日期：2025-04-10').date, undefined)
  assert.equal(suggest('门急诊医药费用明细清单\n期：2025-04-09\n打印\n日期：2025-04-10').date, undefined)
})

test('整段文字可按标签拆分，识别多个互相矛盾的医院、标题或科室时留空', () => {
  const text = '医院名称：' + org + ' 资料名称：门诊病历就诊时间：2025-04-09 09:20就诊科室：' + dept + '诊断：样例'
  assert.deepEqual(suggest(text), { title: '门诊病历', type: '病历', org, dept, date })
  assert.deepEqual(suggest('甲乙医院门诊病历 科室：内科\n丙丁医院检验报告单 科室：外科'), {})
  assert.deepEqual(suggest(org + '费用清单 日 期：2025-04-09 打印日期：2025-04-11'),
    { org, title: '费用清单', type: '票据', date })
})

function mockSession(t, start) {
  let update
  const session = {
    stop: t.mock.fn(), destroy: t.mock.fn(),
    on: (key, fn) => { assert.equal(key, 'updateAnchors'); update = fn },
    start,
    runOCR: t.mock.fn(() => update([{ text: sample }]))
  }
  const page = {
    select(selector) { assert.equal(selector, '#ocrGL'); return this },
    node() { return this },
    exec(fn) { fn([{ node: { getContext: () => ({}) } }]) }
  }
  global.wx = {
    createSelectorQuery: () => page,
    createVKSession: t.mock.fn(() => session),
    getImageInfo({ success }) { success({ width: 4096, height: 3072 }) },
    createOffscreenCanvas: () => ({
      createImage: () => ({ set src(value) { this.onload() } }),
      getContext: () => ({ drawImage() {}, getImageData() { return { data: new Uint8Array(4) } } })
    })
  }
  return { session, page, deliver: () => update([{ text: sample }]) }
}

test('静态识别会话接收缩放后的图像并释放，成功结果仍然只是建议', async t => {
  const { session, page } = mockSession(t, callback => callback())
  const result = await recognize('local.png', page)
  assert.equal(result.fields.date, '2026-12-04')
  assert.equal(wx.createVKSession.mock.calls[0].arguments[0].track.OCR.mode, 2)
  const pixels = session.runOCR.mock.calls[0].arguments[0]
  assert.equal(pixels.width, 1536)
  assert.equal(pixels.height, 1152)
  assert.equal(session.destroy.mock.callCount(), 1)
})

test('图片与会话并行准备，后启动的会话只提交一次，不放大小图', async t => {
  let start
  const { session, page } = mockSession(t, callback => { start = callback })
  wx.getImageInfo = t.mock.fn(({ success }) => success({ width: 400, height: 640 }))
  const job = recognize('small.png', page)
  assert.equal(wx.getImageInfo.mock.callCount(), 1)
  assert.equal(session.runOCR.mock.callCount(), 0)
  start()
  start()
  await job
  assert.equal(session.runOCR.mock.callCount(), 1)
  const { width, height } = session.runOCR.mock.calls[0].arguments[0]
  assert.deepEqual([width, height], [400, 640])
})

test('等待识别结果时可通过会话取帧收到文字，完成后停止取帧', async t => {
  let frame
  const { session, page, deliver } = mockSession(t, callback => callback())
  session.runOCR = t.mock.fn()
  session.requestAnimationFrame = t.mock.fn(callback => { frame = callback; return 9 })
  session.getVKFrame = t.mock.fn(deliver)
  session.cancelAnimationFrame = t.mock.fn()
  const job = recognize('test.png', page)
  frame()
  assert.equal((await job).text, sample)
  frame()
  assert.equal(session.getVKFrame.mock.callCount(), 1)
  assert.equal(session.requestAnimationFrame.mock.callCount(), 1)
  assert.equal(session.cancelAnimationFrame.mock.calls[0].arguments[0], 9)
  assert.equal(session.destroy.mock.callCount(), 1)
})

test('启动、读图或结果回调缺失时共用 8 秒上限，忽略超时后返回的文字', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const missing of ['启动微信识别', '处理图片', '识别文字']) {
    const { session, page, deliver } = mockSession(t, callback => {
      if (missing !== '启动微信识别') setTimeout(callback, 3000)
    })
    if (missing === '处理图片') wx.getImageInfo = () => {}
    session.runOCR = t.mock.fn()
    const stages = []
    const job = recognize('test.png', page, stage => stages.push(stage))
    t.mock.timers.tick(7999)
    assert.equal(stages.at(-1), missing)
    assert.equal(session.destroy.mock.callCount(), 0)
    t.mock.timers.tick(1)
    await assert.rejects(job, new RegExp(missing + '超时'))
    if (missing === '识别文字') deliver()
    assert.equal(session.destroy.mock.callCount(), 1)
  }
})

test('处理返回文字时发生异常也能结束等待并释放会话', async t => {
  const { session, page } = mockSession(t, callback => callback())
  t.mock.method(Date.prototype, 'toISOString', () => { throw new Error('日期解析失败') })
  await assert.rejects(recognize('test.png', page), /日期解析失败/)
  assert.equal(session.destroy.mock.callCount(), 1)
})

test('识别不可用、启动失败或离开页面都能结束任务，不处理迟到的回调', async t => {
  global.wx = {}
  await assert.rejects(recognize('a.png', {}), /手动/)
  const failed = mockSession(t, callback => callback(new Error()))
  await assert.rejects(recognize('a.png', failed.page), /手动/)
  assert.equal(failed.session.destroy.mock.callCount(), 1)
  let late
  const { session, page } = mockSession(t, callback => { late = callback })
  const job = recognize('a.png', page)
  cancel(page)
  late()
  await assert.rejects(job, /停止/)
  assert.equal(session.runOCR.mock.callCount(), 0)
  assert.equal(session.destroy.mock.callCount(), 1)
})
