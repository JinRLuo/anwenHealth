// 仅在手动运行时向百炼发送公开封面，不读取档案或打印识别结果。
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { recognize } = require('./ocr')

async function main() {
  const sample = readFileSync(join(__dirname, '../miniprogram/assets/share-card.jpg'))
  const { text } = await recognize(sample)
  if (!text.replace(/\s/g, '').includes('健康档案管家')) throw new Error('OCR failed')
  console.log('Qwen3.5-OCR 中文识别通过')
}

main().catch(error => {
  console.error('识别检查失败，请核对公开封面、百炼密钥和网络。',
    Number.isInteger(error.status) ? 'HTTP ' + error.status : '')
  process.exitCode = 1
})
