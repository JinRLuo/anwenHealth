// Server-only. Logical comparison ignores volatile login sessions and WAL layout.
const { DatabaseSync, backup } = require('node:sqlite')
const { createHash } = require('node:crypto')
const { join } = require('node:path')
const fs = require('node:fs')

function digest(db) {
  db.exec('BEGIN')
  try {
    const sum = createHash('sha256')
    for (const [table, id] of Object.entries({
      config: 'id', accounts: 'owner', referrals: 'invitee', orders: 'id', archives: 'owner', originals: 'id'
    })) {
      sum.update(table)
      for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY ' + id).iterate()) {
        for (const [column, value] of Object.entries(row)) {
          const data = value instanceof Uint8Array ? value : Buffer.from(JSON.stringify(value))
          sum.update(column + ':' + data.length + ':').update(data)
        }
      }
    }
    return sum.digest('hex')
  } finally { db.exec('ROLLBACK') }
}
async function snapshot(source, output, compare) {
  const live = new DatabaseSync(source, { readOnly: true })
  try {
    if (compare) {
      const copy = new DatabaseSync(output, { readOnly: true })
      try {
        if (digest(live) !== digest(copy)) throw new Error('源库数据已变更，取消切换')
        console.log('SQLite business records identical')
      } finally { copy.close() }
      return
    }
    if (fs.existsSync(output)) throw new Error('快照已存在，拒绝覆盖')
    await backup(live, output)
    const copy = new DatabaseSync(output)
    try {
      copy.exec('PRAGMA journal_mode=DELETE; DELETE FROM sessions; VACUUM')
      if (copy.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('快照检查失败')
      console.log('Consistent SQLite snapshot ready')
    } finally { copy.close() }
  } finally { live.close() }
}
if (require.main === module) {
  process.umask(0o077)
  snapshot('/opt/anwen/server/data/archive.sqlite', join(__dirname, 'snapshot.sqlite'),
    process.argv[2] === 'compare').catch(err => {
    console.error(err.message)
    process.exitCode = 1
  })
}
module.exports = { snapshot }
