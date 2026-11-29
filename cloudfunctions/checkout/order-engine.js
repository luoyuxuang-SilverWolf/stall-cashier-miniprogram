const crypto = require('crypto')
const calc = require('./calc')

const MAX_LINES = 50
const MAX_UNIQUE_GOODS = 30
const MAX_QTY = 9999
const MAX_PRICE = 999999
const DISCOUNT_TYPES = ['none', 'percent', 'fixed_price', 'deduct']
const ORDER_DISCOUNT_TYPES = ['none', 'percent', 'deduct', 'manual']
const ROUND_RULES = ['none', 'round_jiao', 'floor_jiao', 'round_yuan', 'floor_yuan', 'ceil_yuan']
const PAY_METHODS = ['wechat', 'alipay', 'cash', 'credit', 'gift']
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/
const RESERVED_KEYS = ['__proto__', 'prototype', 'constructor']

function validResourceId(value) {
  return ID_PATTERN.test(value) && RESERVED_KEYS.indexOf(value) < 0
}

function fail(code, message, detail) {
  const error = new Error(message)
  error.code = code
  if (detail) error.detail = detail
  return error
}

function finiteNumber(value, code, message) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw fail(code, message)
  return number
}

function normalizeQty(value) {
  const number = finiteNumber(value, 'BAD_QTY', '数量格式不正确')
  const rounded = Math.round(number)
  if (rounded <= 0 || rounded > MAX_QTY) {
    throw fail('BAD_QTY', '数量必须大于 0 且不超过 ' + MAX_QTY)
  }
  if (Math.abs(number - rounded) > 0.000001) {
    throw fail('BAD_QTY', '当前版本只支持整数数量')
  }
  return rounded
}

function normalizeStockQty(value, allowZero) {
  const number = finiteNumber(value, 'BAD_QTY', '数量格式不正确')
  const rounded = Math.round(number)
  const minimumOk = allowZero ? rounded >= 0 : rounded > 0
  if (!minimumOk || rounded > MAX_QTY) {
    throw fail('BAD_QTY', (allowZero ? '数量不能为负且' : '数量必须大于 0 且') + '不超过 ' + MAX_QTY)
  }
  if (Math.abs(number - rounded) > 0.000001) {
    throw fail('BAD_QTY', '当前版本只支持整数数量')
  }
  return rounded
}

function normalizeMoney(value, code, message, max) {
  const number = finiteNumber(value, code, message)
  const rounded = Math.round(number)
  if (rounded < 0 || rounded > (max === undefined ? MAX_PRICE : max)) {
    throw fail(code, message)
  }
  return rounded
}

function normalizeIntentItems(rawItems) {
  if (!Array.isArray(rawItems) || !rawItems.length) throw fail('EMPTY', '订单是空的')
  if (rawItems.length > MAX_LINES) throw fail('TOO_MANY_LINES', '一单最多 ' + MAX_LINES + ' 行')

  const items = rawItems.map((raw, index) => {
    const goodsId = String((raw && raw.goodsId) || '').trim()
    if (!validResourceId(goodsId)) {
      throw fail('BAD_ITEM', '第 ' + (index + 1) + ' 行商品信息不完整')
    }

    const discountType = DISCOUNT_TYPES.indexOf(raw.discountType) >= 0 ? raw.discountType : 'none'
    const discountValue = normalizeMoney(
      raw.discountValue || 0,
      'BAD_DISCOUNT',
      '单品优惠参数不正确',
      MAX_PRICE
    )

    return {
      goodsId,
      qty: normalizeQty(raw.qty),
      price: normalizeMoney(raw.price, 'BAD_PRICE', '售价必须在合理范围内'),
      discountType,
      discountValue
    }
  })

  const groups = groupByGoods(items)
  if (groups.length > MAX_UNIQUE_GOODS) {
    throw fail('TOO_MANY_GOODS', '一单最多 ' + MAX_UNIQUE_GOODS + ' 种不同商品')
  }
  return items
}

function groupByGoods(items) {
  const map = Object.create(null)
  const groups = []
  items.forEach((item, index) => {
    let group = map[item.goodsId]
    if (!group) {
      group = { goodsId: item.goodsId, qty: 0, indexes: [] }
      map[item.goodsId] = group
      groups.push(group)
    }
    group.qty = calc.roundQty(group.qty + item.qty)
    group.indexes.push(index)
  })
  return groups
}

function normalizeOptions(event) {
  const payMethod = PAY_METHODS.indexOf(event.payMethod) >= 0 ? event.payMethod : 'wechat'
  let orderDiscountType =
    ORDER_DISCOUNT_TYPES.indexOf(event.orderDiscountType) >= 0 ? event.orderDiscountType : 'none'
  let orderDiscountValue = normalizeMoney(
    event.orderDiscountValue || 0,
    'BAD_DISCOUNT',
    '整单优惠参数不正确',
    99999999
  )
  let roundOffRule = ROUND_RULES.indexOf(event.roundOffRule) >= 0 ? event.roundOffRule : 'none'

  // “赠送”必须形成 0 元订单，不能记录一笔没有实际收款的营业额。
  if (payMethod === 'gift') {
    orderDiscountType = 'manual'
    orderDiscountValue = 0
    roundOffRule = 'none'
  }

  const creditName = String(event.creditName || '').trim().slice(0, 20)
  const creditPhone = String(event.creditPhone || '').replace(/\D/g, '').slice(0, 20)
  if (payMethod === 'credit' && !creditName) throw fail('BAD_CREDIT', '赊账要填写姓名')
  if (creditPhone && !/^\d{11}$/.test(creditPhone)) {
    throw fail('BAD_CREDIT', '手机号应为 11 位数字')
  }

  return {
    payMethod,
    orderDiscountType,
    orderDiscountValue,
    roundOffRule,
    roundOffValue: 0,
    creditName,
    creditPhone,
    remark: String(event.remark || '').slice(0, 200)
  }
}

function requestHash(orderId, items, options) {
  const body = JSON.stringify({ orderId, items, options })
  return crypto.createHash('sha256').update(body).digest('hex')
}

function proportionalCost(valueNow, qtyNow, sellQty) {
  const value = Math.max(0, Math.round(Number(valueNow) || 0))
  const qty = calc.roundQty(qtyNow)
  const sell = calc.roundQty(sellQty)
  if (value <= 0 || qty <= 0 || sell <= 0) return 0
  if (sell >= qty) return value
  return Math.min(value, Math.max(0, Math.round((value * sell) / qty)))
}

function activeReservations(stock, now) {
  const source = stock && stock.reservations
  const result = Object.create(null)
  if (!source || typeof source !== 'object' || Array.isArray(source)) return result
  Object.keys(source).forEach((orderId) => {
    const item = source[orderId]
    if (!item || Number(item.expiresAt) <= now) return
    const qty = calc.roundQty(item.qty)
    const value = Math.max(0, Math.round(Number(item.value) || 0))
    if (qty <= 0) return
    result[orderId] = Object.assign({}, item, { qty, value })
  })
  return result
}

function reservationTotals(reservations) {
  return Object.keys(reservations || {}).reduce(
    (total, orderId) => {
      const item = reservations[orderId] || {}
      total.qty = calc.roundQty(total.qty + Number(item.qty || 0))
      total.value += Math.max(0, Math.round(Number(item.value) || 0))
      return total
    },
    { qty: 0, value: 0 }
  )
}

function needsSaleOutbox(order) {
  return (order && Array.isArray(order.items) ? order.items : []).some(
    (item) => item && item.stockTracked === true && Number(item.deductedQty) > 0
  )
}

function saleOutboxMatchesOrder(order, outbox) {
  if (!outbox || outbox.action !== 'sale' || !Array.isArray(outbox.events)) return false
  const expected = Object.create(null)
  ;(Array.isArray(order && order.items) ? order.items : []).forEach((item) => {
    if (!item || item.stockTracked !== true || !(Number(item.deductedQty) > 0)) return
    const goodsId = String(item.goodsId || '')
    expected[goodsId] = (expected[goodsId] || 0) + Number(item.deductedQty)
  })
  const actual = Object.create(null)
  for (const event of outbox.events) {
    if (!event || event.type !== 'sale' || !(Number(event.qtyDelta) < 0)) return false
    const goodsId = String(event.goodsId || '')
    actual[goodsId] = (actual[goodsId] || 0) - Number(event.qtyDelta)
  }
  const goodsIds = Object.keys(expected)
  return goodsIds.length === Object.keys(actual).length &&
    goodsIds.every((goodsId) => expected[goodsId] === actual[goodsId])
}

function allocateGroupCost(total, indexes, items) {
  return calc.allocate(
    total,
    indexes.map((index) => items[index].qty)
  )
}

function verifyClientSummary(event, calculated) {
  const fields = ['originalAmount', 'itemDiscount', 'orderDiscount', 'roundOff', 'receivable']
  const mismatches = []
  fields.forEach((field) => {
    if (event[field] === undefined || event[field] === null) return
    const value = Number(event[field])
    if (!Number.isFinite(value) || Math.round(value) !== calculated[field]) mismatches.push(field)
  })
  if (mismatches.length) {
    throw fail('CLIENT_STALE', '客户端金额已变化，请返回购物车重新结算', { fields: mismatches })
  }
}

function orderNoOf(timestamp, orderId) {
  const date = new Date(timestamp + 8 * 60 * 60 * 1000)
  const pad = (number) => (number < 10 ? '0' + number : String(number))
  return (
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    '-' +
    String(orderId).slice(-6).toUpperCase()
  )
}

module.exports = {
  MAX_LINES,
  MAX_UNIQUE_GOODS,
  MAX_QTY,
  MAX_PRICE,
  fail,
  validResourceId,
  normalizeQty,
  normalizeStockQty,
  normalizeMoney,
  normalizeIntentItems,
  normalizeOptions,
  groupByGoods,
  requestHash,
  proportionalCost,
  activeReservations,
  reservationTotals,
  needsSaleOutbox,
  saleOutboxMatchesOrder,
  allocateGroupCost,
  verifyClientSummary,
  orderNoOf
}
