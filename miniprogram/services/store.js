const files = require('./local-files')
const { createArchive, docTypes, visitKinds, unspecified, copy } = require('./archive')
const local = createArchive(files)

async function importOne({ path, name, source, visitId = '' }) {
  if (visitId) local.requireVisit(visitId)
  const { ext, size } = files.inspect(path)
  const snapshot = files.load()
  for (const saved of snapshot.docs) {
    if (saved.size !== size || saved.ext !== ext) continue
    if (await files.matches(path, saved)) {
      const latest = files.load().docs.find(d => d.id === saved.id)
      if (latest) return { doc: copy(latest), duplicate: true }
    }
  }
  const doc = local.newDocument({ ext, size, source, name, visitId })
  try {
    await files.copy(path, doc)
    // The user may have edited visits or notes while the copy was in flight.
    if (visitId) local.requireVisit(visitId)
    const latest = files.load()
    files.commit({ ...latest, docs: [doc, ...latest.docs] })
  } catch (error) {
    files.discard(files.pathFor(doc))
    throw error
  }
  return { doc: copy(doc), duplicate: false }
}

// Serialize imports (including duplicate taps) without blocking normal edits.
let pending = Promise.resolve()
function importFile(input) {
  const task = pending.then(() => importOne(input))
  pending = task.catch(() => {})
  return task
}

module.exports = { ...local, docTypes, visitKinds, unspecified, importFile, pathFor: files.pathFor }

// Installed on launch, before pages load. A network failure never switches back to local writes.
module.exports.useServer = () => Object.assign(module.exports, require('./remote').remoteStore())
