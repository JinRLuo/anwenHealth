// Run on aliapp as the service account. Only touches one new, random test object.
// No production account, metadata database, archive key or real health data is used.
const { randomBytes } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { ossClient, ossStorage, vault } = require('./storage')
const { recognize } = require('./ocr')

async function main() {
  const sample = readFileSync(join(__dirname, '../miniprogram/assets/share-card.jpg'))
  const text = await recognize(sample)
  if (!text.replace(/\s/g, '').includes('健康档案管家')) throw new Error('OCR failed')
  console.log('中文 OCR 通过')
  const client = await ossClient(process.env.OSS_ROLE_NAME || undefined)
  console.log('ECS 实例角色授权成功')
  const storage = ossStorage(client)
  const id = randomBytes(32).toString('hex')
  const crypto = vault(randomBytes(32))
  await storage.put(id, crypto.seal(id, sample))
  try {
    const data = await storage.get(id)
    if (!crypto.open(id, data).equals(sample)) throw new Error('read verification failed')
    console.log('OSS 内网上传、读取及逐字节校验通过')
  } finally {
    await storage.delete(id)
    console.log('OSS 测试对象已删除')
  }
}

main().catch(error => {
  console.error('检查失败，请核对文件、ECS 实例角色和 OSS 访问权限。',
    Number.isInteger(error.status) ? 'HTTP ' + error.status : '')
  process.exitCode = 1
})
