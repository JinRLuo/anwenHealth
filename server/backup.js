const { DatabaseSync, backup } = require('node:sqlite')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const fs = require('node:fs/promises')
const { ossClient, vault } = require('./storage')

// SQLite's online backup API includes committed WAL changes. Do not copy live DB files.
async function backupToOSS(database, key, client) {
  const crypto = vault(key)
  const db = new DatabaseSync(database, { readOnly: true })
  const dir = await fs.mkdtemp(join(tmpdir(), 'anwen-backup-'))
  const path = join(dir, 'snapshot.sqlite')
  try {
    await backup(db, path)
    const copy = new DatabaseSync(path)
    try {
      // A staged upload could have been committed since this snapshot. Never
      // resurrect an old cleanup job that can delete a newer live object.
      copy.exec('DELETE FROM sessions; DELETE FROM originals WHERE doc IS NULL; VACUUM')
      if (copy.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('invalid backup')
    } finally { copy.close() }
    const name = 'backups/v1/' + Date.now() + '-' + randomUUID() + '.bin'
    const bytes = crypto.seal('backup:v1', await fs.readFile(path))
    await client.put(name, bytes, { headers: { 'x-oss-forbid-overwrite': 'true' } })
    return name
  } finally {
    db.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function main() {
  process.umask(0o077)
  const key = Buffer.from(process.env.ARCHIVE_KEY || '', 'hex')
  const [action, source, target] = process.argv.slice(2)
  if (action === 'unpack' && source && target) {
    const bytes = vault(key).open('backup:v1', await fs.readFile(source))
    await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600, flush: true })
    return
  }
  if (action !== 'backup' || process.env.STORAGE !== 'oss') throw new Error('invalid backup configuration')
  const db = join(__dirname, 'data', 'archive.sqlite')
  const client = await ossClient(process.env.OSS_ROLE_NAME || undefined)
  await backupToOSS(db, key, client)
}

if (require.main === module) main().catch(() => {
  console.error('备份或解包失败，请检查配置、磁盘空间与权限。')
  process.exitCode = 1
})

module.exports = { backupToOSS }
