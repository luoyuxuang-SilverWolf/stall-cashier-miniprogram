const storage = require('./storage')
const store = require('./store')

const VERSION = '0.9.5'
const LABEL = '开发测试版V0.9.5'
const BLOCK_KEY = 'client_version_block_v1'

let showing = false

function parse(value) {
  const matched = String(value || '').trim().match(/^[vV]?(\d+)\.(\d+)\.(\d+)$/)
  if (!matched) return null
  return matched.slice(1).map((part) => Number(part))
}

function compare(left, right) {
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index++) {
    if (a[index] > b[index]) return 1
    if (a[index] < b[index]) return -1
  }
  return 0
}

function blockDetails() {
  const saved = storage.get(BLOCK_KEY, null)
  if (!saved || !parse(saved.minClientVersion)) return null
  const result = compare(VERSION, saved.minClientVersion)
  if (result !== null && result >= 0) {
    storage.remove(BLOCK_KEY)
    return null
  }
  return saved
}

function forceSingleMode() {
  try {
    const sync = require('./sync')
    sync.stop()
  } catch (error) {}
  if (store.getMode() === 'team') store.setMode('single')
}

function modalContent(details) {
  return (
    '当前版本：' +
    String((details && details.currentVersion) || VERSION) +
    '\n最低版本：' +
    String((details && details.minClientVersion) || '无法识别') +
    '\n请联系开发人员获取最新测试版本'
  )
}

function showBlocked(details) {
  if (showing || typeof wx === 'undefined' || typeof wx.showModal !== 'function') return
  showing = true
  setTimeout(() => {
    wx.showModal({
      title: '当前版本过低，请联系开发人员',
      content: modalContent(details),
      confirmText: '我知道了',
      showCancel: false,
      success() {
        showing = false
        if (typeof wx.switchTab === 'function') {
          wx.switchTab({ url: '/pages/mine/index' })
        }
      },
      fail() {
        showing = false
      }
    })
  }, 50)
}

function applyBlock(details) {
  const minClientVersion = String(
    (details && details.minClientVersion) || VERSION
  )
  const saved = {
    currentVersion: VERSION,
    minClientVersion: parse(minClientVersion) ? minClientVersion : VERSION,
    blockedAt: Date.now()
  }
  storage.set(BLOCK_KEY, saved)
  forceSingleMode()
  showBlocked(saved)
  return saved
}

function handleCloudError(error) {
  if (!error || error.code !== 'CLIENT_VERSION_TOO_LOW') return false
  applyBlock(error.detail || {})
  error.handled = true
  return true
}

function guardTeamEntry() {
  const details = blockDetails()
  if (!details) return false
  forceSingleMode()
  showBlocked(details)
  return true
}

function isHandledError(error) {
  return !!(error && error.handled)
}

module.exports = {
  VERSION,
  LABEL,
  compare,
  handleCloudError,
  guardTeamEntry,
  isHandledError
}
