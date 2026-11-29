// 多人版关闭“同步店主收款码”后，收款码只保存在当前手机。
// 与团队状态分开存储，云端同步、切换同步模式都不会覆盖本机私有码。

const storage = require('./storage')

const KEY = 'local_payment_qr_v1'

function get() {
  const saved = storage.get(KEY, {}) || {}
  return {
    wechat: String(saved.wechat || ''),
    alipay: String(saved.alipay || '')
  }
}

function set(kind, path) {
  if (kind !== 'wechat' && kind !== 'alipay') return false
  const next = get()
  next[kind] = String(path || '')
  return storage.set(KEY, next)
}

function clear(kind) {
  return set(kind, '')
}

module.exports = { get, set, clear }
