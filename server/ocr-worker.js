// One isolated process per recognition. Read bytes only, with no filenames, URLs or remote models.
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createWorker, OEM } = require('tesseract.js')
const { imageSize } = require('image-size')

async function main() {
  const bytes = readFileSync(0)
  const { width, height, type } = imageSize(bytes)
  if (!['jpg', 'png'].includes(type) || !width || !height || width * height > 24000000) {
    throw new Error('image')
  }
  const worker = await createWorker('chi_sim+eng', OEM.LSTM_ONLY, {
    langPath: join(__dirname, 'models'), cacheMethod: 'none', errorHandler() { process.exit(1) }
  })
  try {
    const { data } = await worker.recognize(bytes)
    process.stdout.write(data.text.trim())
  } finally {
    await worker.terminate()
  }
}

main().catch(() => process.exit(1))
