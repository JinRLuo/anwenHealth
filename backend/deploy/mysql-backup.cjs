// Offline admin tool. The existing OSS role only needs PutObject on backups/v1/.
const { randomUUID } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { gzipSync, gunzipSync } = require('node:zlib')
const context = 'anwen:mysql:sql-gzip:v1'

function encode(crypto, sql) {
  if (!sql.length || !sql.includes('CREATE TABLE ' + String.fromCharCode(96) + 'archive_config')) {
    throw new Error('incomplete backup')
  }
  return crypto.seal(context, gzipSync(sql))
}

function decode(crypto, bytes) {
  return gunzipSync(crypto.open(context, bytes))
}

async function main() {
  process.umask(0o077)
  const { vault, ossClient } = require('/opt/anwen/server/storage')
  const crypto = vault(Buffer.from(process.env.ARCHIVE_KEY, 'hex'))
  const [action, path] = process.argv.slice(2)
  if (action === 'unpack') {
    process.stdout.write(decode(crypto, await readFile(path)))
    return
  }
  if (action !== 'backup' || process.env.STORAGE !== 'oss') throw new Error()
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > 48 * 1024 * 1024) throw new Error('capacity')
    chunks.push(chunk)
  }
  const sql = Buffer.concat(chunks)
  // Only seal and publish after the producer confirmed mysqldump exited successfully.
  const marker = Buffer.from('\n-- ANWEN_DUMP_COMPLETE\n')
  if (!sql.subarray(-marker.length).equals(marker)) throw new Error()
  const bytes = encode(crypto, sql)
  if (!decode(crypto, bytes).equals(sql)) throw new Error()
  if (path) await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
  const client = await ossClient(process.env.OSS_ROLE_NAME || undefined)
  await client.put('backups/v1/mysql-' + Date.now() + '-' + randomUUID() + '.sql.gz.bin', bytes, {
    headers: { 'x-oss-forbid-overwrite': 'true' }
  })
  console.log('Encrypted MySQL snapshot verified and stored')
}

if (require.main === module) main().catch(() => {
  console.error('MySQL backup failed. Check the dump, space, key and OSS role.')
  process.exitCode = 1
})
module.exports = { encode, decode }
