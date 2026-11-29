// 云开发接入点
//
// ⚠️ 把下面的 ENV 换成你的环境 ID（云开发控制台 → 设置 → 环境）
// 留空 = 完全不启用云端，App 行为和现在一模一样，不会报错。

const storage = require('./storage')
const store = require('./store')
const appVersion = require('./app-version')
const diagnosticLog = require('./diagnostic-log')

const ENV = ''

const SHOP_KEY = 'shop_v1'

let inited = false

function enabled() {
  return !!ENV && typeof wx !== 'undefined' && !!wx.cloud
}

function init() {
  if (!enabled()) return false
  if (inited) return true
  try {
    wx.cloud.init({ env: ENV, traceUser: true })
    inited = true
    return true
  } catch (e) {
    console.error('[cloud] init failed', e)
    return false
  }
}

/** 调云函数，统一解包 { ok, data } */
function call(name, data) {
  if (!enabled()) return Promise.reject(new Error('云端未启用'))
  init()

  const payload = Object.assign({}, data || {})
  // 客户端版本由统一入口写入，调用方不能伪造或漏传。
  payload.clientVersion = appVersion.VERSION
  if (
    (name === 'sync' || name === 'checkout') &&
    payload.businessEpoch === undefined &&
    store.getMode() === 'team'
  ) {
    payload.businessEpoch = Math.max(
      0,
      Math.round(Number(store.getState().shop.businessEpoch) || 0)
    )
  }

  const startedAt = Date.now()
  const logFields = {
    service: name,
    action: payload.action || '',
    orderId: payload.clientOrderId || payload.orderId || ''
  }
  if (name === 'checkout') diagnosticLog.record('cloud_request', logFields)

  return wx.cloud
    .callFunction({ name, data: payload })
    .then((res) => {
      const r = (res && res.result) || {}
      if (name === 'checkout' || !r.ok) {
        diagnosticLog.record('cloud_response', Object.assign({}, logFields, {
          code: r.ok ? 'OK' : r.error || 'UNKNOWN',
          durationMs: Date.now() - startedAt
        }))
      }
      if (!r.ok) {
        const err = new Error(r.message || r.error || '云端返回失败')
        err.code = r.error
        err.detail = r.detail
        appVersion.handleCloudError(err)
        throw err
      }
      return r.data
    }, (error) => {
      diagnosticLog.record('cloud_transport_error', Object.assign({}, logFields, {
        code: (error && (error.errCode || error.code)) || 'NETWORK',
        durationMs: Date.now() - startedAt
      }))
      throw error
    })
}

function getShopId() {
  return storage.get(SHOP_KEY, '')
}

function setShopId(id) {
  storage.set(SHOP_KEY, id || '')
}

function uploadShopImage(filePath, kind) {
  if (!enabled()) return Promise.reject(new Error('云端未启用'))
  const shopId = getShopId()
  if (!shopId) return Promise.reject(new Error('还没绑定摊位'))
  init()
  const matched = String(filePath || '').match(/\.[a-zA-Z0-9]+$/)
  const ext = matched ? matched[0] : '.jpg'
  const safeKind = kind === 'alipay' ? 'alipay' : 'wechat'
  const cloudPath =
    'shops/' + shopId + '/payment-' + safeKind + '-' + Date.now() + ext.toLowerCase()
  return wx.cloud.uploadFile({ cloudPath, filePath }).then((result) => result.fileID)
}

module.exports = {
  ENV,
  enabled,
  init,
  call,
  getShopId,
  setShopId,
  uploadShopImage
}
