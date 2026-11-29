// 仅记录排障元数据，不接收请求正文、收款码、顾客资料或云端凭证。
const storage = require('./storage')

const KEY = 'diagnostic_log_v1'
const LIMIT = 300
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/
const SAFE_WORD = /^[A-Za-z0-9_-]{1,40}$/

function safeWord(value) {
  const text = String(value || '')
  return SAFE_WORD.test(text) ? text : ''
}

function safeId(value) {
  const text = String(value || '')
  return SAFE_ID.test(text) ? text : ''
}

function read() {
  const value = storage.get(KEY, [])
  if (!Array.isArray(value)) return []
  const cutoff = Date.now() - MAX_AGE_MS
  return value
    .filter((item) => item && Number.isFinite(Number(item.at)) && Number(item.at) >= cutoff && safeWord(item.event))
    .slice(-LIMIT)
    .map((source) => {
      const item = { at: Math.round(Number(source.at)), event: safeWord(source.event) }
      ;['service', 'action', 'code', 'stage'].forEach((key) => {
        const value = safeWord(source[key])
        if (value) item[key] = value
      })
      const orderId = safeId(source.orderId)
      if (orderId) item.orderId = orderId
      if (Number.isFinite(Number(source.durationMs))) {
        item.durationMs = Math.max(0, Math.min(600000, Math.round(Number(source.durationMs))))
      }
      if (Number(source.repeat) > 1) item.repeat = Math.min(9999, Math.round(Number(source.repeat)))
      if (Number.isFinite(Number(source.lastAt)) && Number(source.lastAt) >= item.at) {
        item.lastAt = Math.round(Number(source.lastAt))
      }
      return item
    })
}

function record(event, fields) {
  try {
    const name = safeWord(event)
    if (!name) return false
    const source = fields || {}
    const item = { at: Date.now(), event: name }
    const service = safeWord(source.service)
    const action = safeWord(source.action)
    const code = safeWord(source.code)
    const orderId = safeId(source.orderId)
    const stage = safeWord(source.stage)
    if (service) item.service = service
    if (action) item.action = action
    if (code) item.code = code
    if (orderId) item.orderId = orderId
    if (stage) item.stage = stage
    if (Number.isFinite(Number(source.durationMs))) {
      item.durationMs = Math.max(0, Math.min(600000, Math.round(Number(source.durationMs))))
    }
    const entries = read()
    const last = entries[entries.length - 1]
    if (
      last && item.at - Number(last.at) < 60000 &&
      ['event', 'service', 'action', 'code', 'orderId', 'stage'].every(
        (key) => last[key] === item[key]
      )
    ) {
      last.repeat = Math.min(9999, (Number(last.repeat) || 1) + 1)
      last.lastAt = item.at
    } else {
      entries.push(item)
    }
    return storage.set(KEY, entries.slice(-LIMIT))
  } catch (error) {
    // 排障记录绝不能影响收银流程。
    return false
  }
}

function buildExport(version) {
  const lines = [
    '摆摊收银台 本机排障日志',
    '版本：' + String(version || '未知'),
    '导出时间：' + new Date().toISOString(),
    '说明：只包含当前微信账号在当前手机的小程序运行元数据，不含云函数日志、收款码和顾客资料。',
    ''
  ]
  const entries = read()
  if (!entries.length) lines.push('暂无本机排障记录。')
  entries.forEach((item) => lines.push(JSON.stringify(item)))
  return lines.join('\n')
}

function exportFile(version) {
  const content = buildExport(version)
  if (
    typeof wx === 'undefined' ||
    typeof wx.getFileSystemManager !== 'function' ||
    !wx.env || !wx.env.USER_DATA_PATH
  ) {
    return { ok: false, content, error: '当前微信环境不支持写入本地文件' }
  }
  const filePath = wx.env.USER_DATA_PATH + '/stall-diagnostic-log.txt'
  try {
    wx.getFileSystemManager().writeFileSync(filePath, content, 'utf8')
    return { ok: true, filePath, content }
  } catch (error) {
    return { ok: false, content, error: '写入本地日志文件失败' }
  }
}

module.exports = { read, record, buildExport, exportFile, LIMIT }
