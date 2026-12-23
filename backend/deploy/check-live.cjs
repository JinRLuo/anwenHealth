// Check local health and the configured WeChat URL challenge. No order or login is created.
const { createHash, randomBytes } = require('node:crypto')
const assert = require('node:assert/strict')
const call = (path, options = {}, port = 18787) => fetch('http://127.0.0.1:' + port + '/v1/' + path,
  { redirect: 'error', signal: AbortSignal.timeout(8000), ...options })

async function check() {
  const auth = 'Bearer ' + randomBytes(32).toString('hex')
  assert.equal((await call('archive', { headers: { Authorization: auth } })).status, 401)
  assert.equal((await call('upload', { method: 'POST' }, 18788)).status, 401)
  assert.equal((await call('original/d1', {}, 18788)).status, 401)
  assert.equal((await call('upload', { method: 'POST' })).status, 404)
  assert.equal((await call('account', {}, 18788)).status, 404)
  const login = await call('login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(login.status, 400)
  if (process.env.WX_PUSH_TOKEN) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const nonce = randomBytes(16).toString('hex')
    const echostr = randomBytes(16).toString('hex')
    const signature = createHash('sha1').update([process.env.WX_PUSH_TOKEN, timestamp, nonce].sort().join('')).digest('hex')
    const challenge = await call('wechat/notify?' + new URLSearchParams({ timestamp, nonce, echostr, signature }))
    assert.equal(challenge.status, 200)
    assert.equal(await challenge.text(), echostr)
    console.log('WeChat signed URL verification passed')
  }
  console.log('Application checks passed')
}
check().catch(e => {
  console.error('Application checks failed', e.name, Number.isInteger(e.actual) ? e.actual : '')
  process.exitCode = 1
})
