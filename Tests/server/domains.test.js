const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const { checkDomains } = require('../../server/check-domains')
const { appid } = require('../../miniprogram/project.config.json')
const { origins } = require('../../miniprogram/services/remote')

test('体验版预检使用正式 AppID，分别检查微信三项登记，拒绝意外响应', async t => {
  const options = { WX_APP_ID: appid, WX_APP_SECRET: 'sample' }
  const domains = { requestdomain: [], uploaddomain: [], downloaddomain: [] }
  t.mock.method(global, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(init.redirect, 'error')
    if (url === 'https://api.weixin.qq.com/cgi-bin/stable_token') {
      assert.equal(body.appid, appid)
      assert.equal(body.force_refresh, false)
      return Response.json({ access_token: 'example' })
    }
    assert.equal(url, 'https://api.weixin.qq.com/wxa/getwxadevinfo?access_token=example')
    assert.deepEqual(body, { action: 'getserverdomain' })
    return Response.json(domains)
  })
  await assert.rejects(checkDomains({ ...options, WX_APP_ID: 'other' }), /不匹配/)
  assert.deepEqual(await checkDomains(options), Object.keys(domains))
  domains.requestdomain.push(origins.api)
  domains.downloaddomain.push(origins.api)
  domains.uploaddomain.push(origins.api)
  assert.deepEqual(await checkDomains(options), ['uploaddomain', 'downloaddomain'])
  domains.uploaddomain.push(origins.upload)
  domains.downloaddomain.push(origins.upload)
  assert.deepEqual(await checkDomains(options), [])
  delete domains.requestdomain
  await assert.rejects(checkDomains(options), /不完整/)
})

test('从标准输入执行检查时，未配置凭证不能误报成功', () => {
  const result = spawnSync(process.execPath, ['-'], {
    input: readFileSync(require.resolve('../../server/check-domains')), env: {}
  })
  assert.equal(result.status, 2)
})
