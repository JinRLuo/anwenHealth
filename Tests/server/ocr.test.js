const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { recognize } = require('../../server/ocr')

const asset = name => readFileSync(join(__dirname, '../../miniprogram/assets/', name))
const jpg = asset('share-card.jpg')
const png = asset('home.png')
const sample = {
  text: '示例市第一医院\n检验报告单\n科室：消化内科\n采样时间：2025-04-08\n报告日期：2025-04-09',
  fields: { title: '检验报告单', type: '检验', date: '2025-04-09', org: '示例市第一医院', dept: '消化内科' }
}

function completion(content, finish_reason = 'stop') {
  return Response.json({ choices: [{ finish_reason, message: { content } }] })
}

test.beforeEach(t => {
  const original = process.env.DASHSCOPE_API_KEY
  process.env.DASHSCOPE_API_KEY = 'fake-test-key'
  t.after(() => {
    if (original === undefined) delete process.env.DASHSCOPE_API_KEY
    else process.env.DASHSCOPE_API_KEY = original
  })
})

test('仅向百炼发送单张原图和指令，支持 JPG、PNG、纯 JSON 和带围栏的 JSON', async t => {
  const output = JSON.stringify(sample)
  const stub = t.mock.method(global, 'fetch', async () => completion(output))
  for (const [bytes, mime] of [[jpg, 'image/jpeg'], [png, 'image/png']]) {
    assert.deepEqual(await recognize(bytes), sample)
    const [url, request] = stub.mock.calls.at(-1).arguments
    assert.equal(url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
    assert.equal(request.method, 'POST')
    assert.equal(request.redirect, 'error')
    assert.equal(request.headers.Authorization, 'Bearer fake-test-key')
    assert.doesNotMatch(request.body, /fake-test-key|wxfile:|share-card/)
    const { model, messages } = JSON.parse(request.body)
    assert.equal(model, 'qwen3.5-ocr')
    assert.equal(messages.length, 1)
    assert.equal(messages[0].role, 'user')
    const [image, instruction] = messages[0].content
    assert.equal(image.image_url.url, 'data:' + mime + ';base64,' + bytes.toString('base64'))
    assert.match(instruction.text, /title.*type.*date.*org.*dept/)
    assert.match(instruction.text, /dept 优先取就诊、开单或送检科室/)
    stub.mock.mockImplementation(async () => completion('```json\n' + output + '\n```'))
  }
  assert.equal(stub.mock.callCount(), 2)
})

test('过滤无效字段和就诊归属，不从全文重新推断缺失信息', async t => {
  const fields = {
    title: '  检验报告单 ', type: '未知类型', date: '2025-02-29', org: ['示例医院'], dept: '字'.repeat(101),
    visitId: 'v1', status: 'ok', dateUnknown: true
  }
  t.mock.method(global, 'fetch', async () => completion(JSON.stringify({ text: sample.text, fields })))
  assert.deepEqual(await recognize(jpg), { text: sample.text, fields: { title: '检验报告单' } })
  Object.assign(fields, { title: '原件未注明', date: '2999-01-01' })
  assert.deepEqual((await recognize(jpg)).fields, {})
})

test('缺少密钥或图片不合格时不发送请求，不调用本机 OCR', async t => {
  const stub = t.mock.method(global, 'fetch', async () => completion('{}'))
  await assert.rejects(recognize(Buffer.from('broken')), { status: 422 })
  await assert.rejects(recognize(Buffer.from('%PDF-1.4')), { status: 422 })
  delete process.env.DASHSCOPE_API_KEY
  await assert.rejects(recognize(jpg), { status: 503 })
  assert.equal(stub.mock.callCount(), 0)
})

test('空白、截断、损坏的模型输出不可写入表单，服务异常不泄露内容或重复请求', async t => {
  const secret = 'fake-test-key 敏感全文'
  const stub = t.mock.method(global, 'fetch', async () => {})
  const cases = [
    [() => completion(JSON.stringify({ text: '  ', fields: sample.fields })), 422],
    [() => completion(JSON.stringify(sample), 'length'), 422],
    [() => completion(sample.text + secret), 422],
    [() => Response.json({}), 422],
    [() => new Response(secret), 503],
    [() => new Response(secret, { status: 401 }), 503],
    [() => new Response(secret, { status: 429 }), 429],
    [() => new Response(secret, { status: 413 }), 422],
    [() => { throw new Error(secret) }, 503]
  ]
  for (const [reply, status] of cases) {
    stub.mock.mockImplementation(reply)
    await assert.rejects(recognize(jpg), error => {
      assert.equal(error.status, status)
      assert.doesNotMatch(error.message, /fake-test-key|敏感全文|示例市第一医院/)
      return true
    })
  }
  assert.equal(stub.mock.callCount(), cases.length)
})

test('取消识别和服务端超时都会中断百炼请求', async t => {
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const stub = t.mock.method(global, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const client = new AbortController()
  const first = recognize(jpg, client.signal)
  client.abort()
  await assert.rejects(first)
  assert.ok(stub.mock.calls[0].arguments[1].signal.aborted)
  const second = recognize(png)
  timeout.abort()
  await assert.rejects(second, { status: 504 })
  assert.equal(stub.mock.callCount(), 2)
})
