const { createHmac, createHash, createDecipheriv, timingSafeEqual } = require('node:crypto')
const { check, ClientError } = require('./errors')

const hmac = (key, value) => createHmac('sha256', key).update(value).digest('hex')

function same(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

// 小程序虚拟支付「道具直购」。signData 必须按发给客户端的原始字符串签名。
// paySig 使用虚拟支付 AppKey，signature 使用当前登录的 session_key。
function virtualPayment({ offerId, appKey, env = 0 } = {}) {
  const enabled = Boolean(offerId && appKey)
  return {
    enabled, env,
    sign(order, sessionKey) {
      check(enabled, '会员购买暂未开放。', 503)
      check(typeof sessionKey === 'string' && sessionKey, '请重新登录后再购买。', 401)
      const signData = JSON.stringify({
        offerId, buyQuantity: 1, env, currencyType: 'CNY',
        productId: order.product, goodsPrice: order.price, outTradeNo: order.id, attach: ''
      })
      return {
        mode: 'short_series_goods', signData,
        paySig: hmac(appKey, 'requestVirtualPayment&' + signData),
        signature: hmac(sessionKey, signData)
      }
    }
  }
}

// 微信消息推送。明文模式校验 URL 上的 signature；安全模式另外校验 msg_signature 并解密消息体。
function wechatPush({ token, aesKey, appid } = {}) {
  const enabled = Boolean(token)
  const key = aesKey ? Buffer.from(aesKey + '=', 'base64') : null
  if (key && key.length !== 32) throw new Error('EncodingAESKey 应为 43 位')
  const digest = parts => createHash('sha1').update(parts.map(String).sort().join('')).digest('hex')

  function verify(query) {
    const { signature, timestamp, nonce } = query
    check(enabled && timestamp && nonce && signature && same(digest([token, timestamp, nonce]), signature),
      '签名无效。', 401)
  }

  function decrypt(query, encrypted) {
    check(key, '未配置消息加密密钥。', 400)
    check(typeof encrypted === 'string' && query.msg_signature &&
      same(digest([token, query.timestamp, query.nonce, encrypted]), query.msg_signature), '签名无效。', 401)
    let plain
    try {
      const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
      decipher.setAutoPadding(false)
      plain = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()])
      const pad = plain[plain.length - 1]
      if (pad < 1 || pad > 32) throw new Error('padding')
      plain = plain.subarray(0, plain.length - pad)
    } catch (_) { throw new ClientError(400, '消息解密失败。') }
    const length = plain.readUInt32BE(16)
    check(20 + length <= plain.length, '消息解密失败。')
    check(!appid || plain.subarray(20 + length).toString() === appid, '消息来源不符。', 401)
    return plain.subarray(20, 20 + length).toString()
  }

  // 返回解析后的 JSON 消息；URL 校验请求返回 { echostr }。
  function read(method, query, raw) {
    verify(query)
    if (method === 'GET') return { echostr: String(query.echostr || '') }
    let message
    try { message = JSON.parse(raw.toString()) } catch (_) {
      throw new ClientError(400, '消息推送请使用 JSON 格式。')
    }
    check(message && typeof message === 'object', '消息推送请使用 JSON 格式。')
    if (key || message.Encrypt !== undefined) {
      try { message = JSON.parse(decrypt(query, message.Encrypt)) } catch (error) {
        if (error instanceof ClientError) throw error
        throw new ClientError(400, '消息推送请使用 JSON 格式。')
      }
    }
    return message
  }

  return { enabled, read }
}

module.exports = { virtualPayment, wechatPush, hmac }
