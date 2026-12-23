const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { diskStorage, roleStorage } = require('./storage')
const { repository } = require('./repository')
const { servers, wechatLogin } = require('./http')
const { virtualPayment, wechatPush } = require('./payment')

async function main() {
  process.umask(0o077)
  const { WX_APP_ID, WX_APP_SECRET, ARCHIVE_KEY, OSS_ROLE_NAME, STORAGE = 'oss' } = process.env
  const { XPAY_OFFER_ID, XPAY_APP_KEY, XPAY_ENV = '0', WX_PUSH_TOKEN, WX_PUSH_AES_KEY } = process.env
  if (!WX_APP_ID || !WX_APP_SECRET || !/^[a-f0-9]{64}$/i.test(ARCHIVE_KEY || '') ||
      !['disk', 'oss'].includes(STORAGE) || !['0', '1'].includes(XPAY_ENV) ||
      (WX_PUSH_AES_KEY && !/^[A-Za-z0-9+/]{43}$/.test(WX_PUSH_AES_KEY))) {
    throw new Error('invalid configuration')
  }
  // 虚拟支付需要 OfferID、AppKey 和消息推送 Token，任一缺失时只关闭购买入口。
  const push = wechatPush({ token: WX_PUSH_TOKEN, aesKey: WX_PUSH_AES_KEY, appid: WX_APP_ID })
  const payment = virtualPayment(push.enabled ? { offerId: XPAY_OFFER_ID, appKey: XPAY_APP_KEY, env: Number(XPAY_ENV) } : {})
  if (!payment.enabled) console.warn('未完整配置虚拟支付，会员购买入口已关闭。')
  if (!process.env.DASHSCOPE_API_KEY?.trim()) console.warn('未配置百炼 API Key，资料识别已关闭。')
  const directory = join(__dirname, 'data')
  mkdirSync(directory, { recursive: true })
  const storage = STORAGE === 'oss'
    ? roleStorage(OSS_ROLE_NAME || undefined)
    : diskStorage(join(directory, 'originals'))
  const repo = repository({
    database: join(directory, 'archive.sqlite'), key: Buffer.from(ARCHIVE_KEY, 'hex'),
    namespace: WX_APP_ID + ':' + STORAGE, storage
  })
  const { api, upload } = servers(repo, wechatLogin(WX_APP_ID, WX_APP_SECRET), undefined, { payment, push })
  api.listen(8787, '127.0.0.1')
  upload.listen(8788, '127.0.0.1')
  async function cleanup() {
    try { await repo.collect() } catch (_) { console.warn('档案清理任务失败') }
    setTimeout(cleanup, 60000).unref()
  }
  cleanup()
}

main().catch(() => {
  console.error('启动失败，请检查微信配置、档案密钥、数据目录和 ECS 角色。')
  process.exitCode = 1
})
