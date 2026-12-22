const { createCipheriv, createDecipheriv, randomBytes, createHmac } = require('node:crypto')
const { mkdirSync } = require('node:fs')
const fs = require('node:fs/promises')
const { join } = require('node:path')

// Bind every encrypted record to its owner and purpose. The key lives outside SQLite and OSS.
function vault(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('需要 32 字节的档案密钥')
  return {
    fingerprint: value => createHmac('sha256', key).update(value).digest('hex'),
    seal(context, value) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.from(context))
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    },
    open(context, value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      cipher.setAAD(Buffer.from(context))
      cipher.setAuthTag(value.subarray(-16))
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()])
    }
  }
}

function diskStorage(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return {
    put: (id, bytes) => fs.writeFile(join(directory, id), bytes, { flag: 'wx', mode: 0o600, flush: true }),
    get: id => fs.readFile(join(directory, id)),
    delete: id => fs.rm(join(directory, id), { force: true })
  }
}

async function ossClient(roleName) {
  const Credential = require('@alicloud/credentials')
  const credentials = new Credential.default(new Credential.Config({
    type: 'ecs_ram_role', roleName, disableIMDSv1: true
  }))
  const refreshSTSToken = async () => {
    const { accessKeyId, accessKeySecret, securityToken } = await credentials.getCredential()
    if (!securityToken) throw new Error('缺少 ECS 实例角色临时凭证')
    return { accessKeyId, accessKeySecret, stsToken: securityToken }
  }
  const OSS = require('ali-oss')
  return new OSS({
    ...ossOptions, ...await refreshSTSToken(), refreshSTSToken, refreshSTSTokenInterval: 60000
  })
}

// The SDK adds the bucket prefix to the regional endpoint exactly once.
const ossOptions = {
  region: 'oss-cn-guangzhou', bucket: 'anwen-health',
  endpoint: 'https://oss-cn-guangzhou-internal.aliyuncs.com',
  secure: true, authorizationV4: true, timeout: 30000
}

// ECS roles may be attached after deployment. Retry initialization on the
// next operation without changing backends or disabling metadata access.
function roleStorage(roleName, connect = ossClient) {
  let pending
  function client() {
    if (!pending) pending = connect(roleName).catch(error => {
      pending = null
      throw error
    })
    return pending
  }
  return ossStorage({
    put: async (...args) => (await client()).put(...args),
    get: async (...args) => (await client()).get(...args),
    delete: async (...args) => (await client()).delete(...args)
  })
}

function ossStorage(client) {
  const name = id => 'originals/v1/' + id
  return {
    put: (id, bytes) => client.put(name(id), bytes, {
      mime: 'application/octet-stream',
      headers: { 'x-oss-forbid-overwrite': 'true' }
    }),
    get: async id => (await client.get(name(id))).content,
    delete: id => client.delete(name(id))
  }
}

module.exports = { vault, diskStorage, ossClient, ossStorage, ossOptions, roleStorage }
