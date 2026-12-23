// Run on the application server. Never print the access token, URL or error body.
const target = {
  appid: 'wx1778d244b58c1cb4',
  requestdomain: 'https://anwen-api.piuiq.com',
  uploaddomain: 'https://anwen-upload.piuiq.com',
  downloaddomain: 'https://anwen-upload.piuiq.com'
}

async function post(path, body) {
  const response = await fetch('https://api.weixin.qq.com/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(10000), body: JSON.stringify(body)
  })
  const result = await response.json()
  if (!response.ok || result.errcode) {
    const error = new Error('微信接口查询失败')
    if (Number.isInteger(result.errcode)) error.wxCode = result.errcode
    throw error
  }
  return result
}

async function checkDomains({ WX_APP_ID: appid, WX_APP_SECRET: secret }) {
  if (appid !== target.appid || !secret) throw new Error('微信配置不匹配')
  const auth = await post('cgi-bin/stable_token', {
    grant_type: 'client_credential', appid, secret, force_refresh: false
  })
  if (!auth.access_token) throw new Error('未获取微信凭证')
  const result = await post('wxa/getwxadevinfo?access_token=' + encodeURIComponent(auth.access_token),
    { action: 'getserverdomain' })
  const missing = []
  for (const key of ['requestdomain', 'uploaddomain', 'downloaddomain']) {
    if (!Array.isArray(result[key])) throw new Error('微信返回的配置不完整')
    if (!result[key].includes(target[key])) missing.push(key)
  }
  return missing
}

if (require.main === module || __filename === '[stdin]') checkDomains(process.env).then(missing => {
  for (const key of missing) console.error('缺少合法域名', key, target[key])
  if (missing.length) process.exitCode = 1
  else console.log(target.appid, '请求、上传和下载域名均已登记')
}).catch(error => {
  console.error('未能查询域名，请检查 AppID、微信凭证和网络。', error.wxCode || '')
  process.exitCode = 2
})

module.exports = { checkDomains }
