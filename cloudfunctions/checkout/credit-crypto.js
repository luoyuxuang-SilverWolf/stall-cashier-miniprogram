const crypto = require('crypto')

function key() {
  const raw = String(process.env.CREDIT_DATA_KEY || '')
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    const error = new Error('云端未配置赊账资料加密密钥，请联系开发人员')
    error.code = 'CREDIT_KEY_MISSING'
    throw error
  }
  return Buffer.from(raw, 'hex')
}

function isReady() {
  return /^[0-9a-fA-F]{64}$/.test(String(process.env.CREDIT_DATA_KEY || ''))
}

function encrypt(name, phone) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv)
  const payload = Buffer.from(JSON.stringify({ name: name || '', phone: phone || '' }))
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()])
  return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')
}

function decrypt(value) {
  if (!String(value || '').startsWith('v1:')) throw new Error('赊账资料格式不正确')
  const bytes = Buffer.from(value.slice(3), 'base64')
  if (bytes.length < 29) throw new Error('赊账资料已损坏')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  const result = JSON.parse(Buffer.concat([
    decipher.update(bytes.subarray(28)), decipher.final()
  ]).toString('utf8'))
  return { name: String(result.name || ''), phone: String(result.phone || '') }
}

function publicOrder(order) {
  const safe = Object.assign({}, order)
  const credit = safe.creditSecure ? decrypt(safe.creditSecure) : {
    name: String(safe.creditName || ''), phone: String(safe.creditPhone || '')
  }
  delete safe.creditSecure
  delete safe.holdToken
  delete safe.displayPermit
  delete safe.requestHash
  safe.creditName = credit.name
  safe.creditPhone = credit.phone
  return safe
}

module.exports = { encrypt, decrypt, publicOrder, isReady }
