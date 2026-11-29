// 本地存储封装：统一异常处理，避免存储超限直接崩页面

const PREFIX = 'stall:'

function get(key, fallback) {
  try {
    const v = wx.getStorageSync(PREFIX + key)
    if (v === '' || v === undefined || v === null) return fallback
    return v
  } catch (e) {
    console.error('[storage] get failed', key, e)
    return fallback
  }
}

// 需要防止“读取失败被当作空数据”时使用；调用方必须处理异常。
function getStrict(key, fallback) {
  const v = wx.getStorageSync(PREFIX + key)
  return v === '' || v === undefined || v === null ? fallback : v
}

function set(key, value) {
  try {
    wx.setStorageSync(PREFIX + key, value)
    return true
  } catch (e) {
    console.error('[storage] set failed', key, e)
    return false
  }
}

function remove(key) {
  try {
    wx.removeStorageSync(PREFIX + key)
  } catch (e) {
    console.error('[storage] remove failed', key, e)
  }
}

function removeStrict(key) {
  wx.removeStorageSync(PREFIX + key)
}

/** 存储占用（KB），用于设置页展示与超限预警 */
function info() {
  try {
    const res = wx.getStorageInfoSync()
    return { keys: res.keys, currentSize: res.currentSize, limitSize: res.limitSize }
  } catch (e) {
    return { keys: [], currentSize: 0, limitSize: 0 }
  }
}

module.exports = { get, getStrict, set, remove, removeStrict, info }
