class ClientError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function check(condition, message = '请求格式有误。', status = 400) {
  if (!condition) throw new ClientError(status, message)
}

module.exports = { ClientError, check }
