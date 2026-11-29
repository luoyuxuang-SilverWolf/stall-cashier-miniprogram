// 单人版离线统计账簿。按自然日拆 key，避免订单/流水缓存裁剪后统计也随之消失。
const storage = require('./storage')
const calc = require('./calc')

const META_KEY = 'local_report_meta_v1'
const PENDING_KEY = 'local_report_pending_v1'
const DAY_PREFIX = 'local_report_day_v1_'
const DAY_MS = 86400000
let meta = null
let healthy = true

function dayKey(timestamp) {
  return new Date(Number(timestamp) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function nextDay(key) {
  return dayKey(Date.parse(key + 'T00:00:00Z') + DAY_MS)
}

function newDay(key) {
  return {
    day: key,
    sales: { turnover: 0, original: 0, discount: 0, roundOff: 0, orders: 0, items: 0,
      cost: 0, missingCost: 0, goods: Object.create(null), categories: Object.create(null), pays: Object.create(null) },
    receipts: 0,
    voids: { count: 0, amount: 0 },
    movements: Object.create(null)
  }
}

function number(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

function entry(map, key, fields) {
  if (key === '__proto__' || key === 'prototype' || key === 'constructor') key = '$' + key
  if (!Object.prototype.hasOwnProperty.call(map, key)) map[key] = Object.assign({}, fields)
  return map[key]
}

function applySale(day, order, sign) {
  const sales = day.sales
  sales.turnover += sign * number(order.receivable)
  sales.original += sign * number(order.originalAmount)
  sales.discount += sign * (number(order.itemDiscount) + number(order.orderDiscount))
  sales.roundOff += sign * number(order.roundOff)
  sales.orders += sign
  sales.items += sign * number(order.itemCount)
  if (order.costTotal === null || order.costTotal === undefined) sales.missingCost += sign
  else sales.cost += sign * number(order.costTotal)

  const pay = entry(sales.pays, String(order.payMethod || 'other'), { amount: 0, count: 0 })
  pay.amount += sign * number(order.receivable)
  pay.count += sign

  const items = Array.isArray(order.items) ? order.items : []
  const adjustment = items.reduce((sum, item) => sum + Math.round(number(item.linePaid)), 0) - Math.round(number(order.receivable))
  const weights = items.map((item) => Math.max(0, number(item.linePaid)))
  const safeWeights = weights.some((value) => value > 0) ? weights : weights.map(() => 1)
  const allocation = calc.allocate(Math.abs(adjustment), safeWeights)
  const roundOff = Math.round(number(order.roundOff))
  const roundAllocation = calc.allocate(Math.abs(roundOff), safeWeights)
  let itemAmount = 0
  let itemDiscount = 0
  let itemCost = 0
  items.forEach((item, index) => {
    const revenue = number(item.linePaid) - Math.sign(adjustment) * allocation[index]
    const discount = number(item.lineOriginal) - revenue - Math.sign(roundOff) * roundAllocation[index]
    itemAmount += revenue
    itemDiscount += discount
    if (item.lineCost !== null && item.lineCost !== undefined) itemCost += number(item.lineCost)
    const categoryId = String(item.categoryId || 'history_unknown')
    const categoryName = String(item.categoryName || '历史分类未知')
    const goodsId = String(item.goodsId || item.name || 'unknown')
    const name = String(item.name || '未命名商品')
    const goods = entry(sales.goods, JSON.stringify([goodsId, name, categoryId, categoryName]),
      { goodsId, name, categoryId, categoryName, qty: 0, amount: 0, discount: 0, cost: 0, missingCost: 0 })
    const category = entry(sales.categories, JSON.stringify([categoryId, categoryName]),
      { categoryId, name: categoryName, qty: 0, amount: 0, discount: 0, cost: 0, missingCost: 0 })
    ;[goods, category].forEach((target) => {
      target.qty += sign * number(item.qty)
      target.amount += sign * revenue
      target.discount += sign * discount
      if (item.lineCost === null || item.lineCost === undefined) target.missingCost += sign
      else target.cost += sign * number(item.lineCost)
    })
  })
  const amountGap = Math.round(number(order.receivable) - itemAmount)
  const discountGap = Math.round(number(order.itemDiscount) + number(order.orderDiscount) - itemDiscount)
  const costKnown = order.costTotal !== null && order.costTotal !== undefined
  const costGap = costKnown ? Math.round(number(order.costTotal) - itemCost) : 0
  if (amountGap || discountGap || costGap || (!items.length && !costKnown)) {
    const fields = { goodsId: '', name: '未分摊调整', categoryId: 'unallocated_adjustment',
      categoryName: '未分摊调整', qty: 0, amount: 0, discount: 0,
      cost: 0, missingCost: 0 }
    const goods = entry(sales.goods, 'unallocated_adjustment', fields)
    const category = entry(sales.categories, 'unallocated_adjustment',
      { categoryId: 'unallocated_adjustment', name: '未分摊调整',
        qty: 0, amount: 0, discount: 0, cost: 0, missingCost: 0 })
    ;[goods, category].forEach((row) => {
      row.amount += sign * amountGap
      row.discount += sign * discountGap
      row.cost += sign * costGap
      if (!items.length && !costKnown) row.missingCost += sign
    })
  }
}

function applyLog(day, log) {
  const type = String(log.type || 'other')
  const goodsId = String(log.goodsId || 'unknown')
  const name = String(log.name || '未命名商品')
  const categoryId = String(log.categoryId || 'history_unknown')
  const categoryName = String(log.categoryName || '历史分类未知')
  const movement = entry(day.movements,
    JSON.stringify([type, goodsId, name, categoryId, categoryName]),
    { type, goodsId, name, categoryId, categoryName, qty: 0, amount: 0, count: 0 })
  movement.qty += number(log.delta)
  movement.amount += number(log.amount)
  movement.count++
}

function dayFor(key) {
  const saved = storage.get(DAY_PREFIX + key, null)
  if (saved) return saved
  if (meta && meta.days.indexOf(key) >= 0) {
    healthy = false
    return null
  }
  return newDay(key)
}

function creditFromOrders(orders, complete) {
  const credit = { amount: 0, count: 0, complete }
  orders.forEach((order) => {
    if (order.payMethod !== 'credit' || order.status !== 'paid' || order.settled) return
    credit.amount += Math.max(0, Math.round(number(order.receivable)))
    credit.count++
  })
  return credit
}

function adjustCredit(amount, count) {
  meta.credit.amount += Math.round(number(amount))
  meta.credit.count += count
  if (meta.credit.amount < 0 || meta.credit.count < 0) healthy = false
}

function saveMutation(state, key, apply) {
  if (!meta || !healthy) return false
  const day = dayFor(key)
  if (!day) return false
  apply(day, meta)
  if (!healthy) return false
  const revision = meta.revision + 1
  if (!storage.set(PENDING_KEY, { key, revision })) {
    healthy = false
    return false
  }
  state.reportRevision = revision
  if (!storage.set(DAY_PREFIX + key, day)) {
    healthy = false
    return false
  }
  if (meta.days.indexOf(key) < 0) meta.days.push(key)
  meta.revision = revision
  if (!storage.set(META_KEY, meta)) {
    healthy = false
    return false
  }
  storage.remove(PENDING_KEY)
  return true
}

function initialize(state) {
  meta = storage.get(META_KEY, null)
  healthy = true
  if (meta && meta.version === 1) {
    if (storage.get(PENDING_KEY, null)) healthy = false
    if (state.reportRevision === undefined && Number(meta.revision) > 0) healthy = false
    if (state.reportRevision !== undefined && Number(state.reportRevision) !== Number(meta.revision)) healthy = false
    else state.reportRevision = meta.revision
    if (!meta.credit) {
      const orders = Array.isArray(state.orders) ? state.orders : []
      const complete = orders.length < 1000 &&
        meta.salesFrom <= dayKey(state.createdAt || Date.now())
      meta.credit = creditFromOrders(orders, complete)
      if (healthy && !storage.set(META_KEY, meta)) healthy = false
    }
    return status()
  }

  if (storage.get(PENDING_KEY, null)) {
    healthy = false
    return status()
  }

  const now = Date.now()
  const orders = Array.isArray(state.orders) ? state.orders : []
  const logs = Array.isArray(state.logs) ? state.logs : []
  const salesOldest = orders.reduce((min, order) => Math.min(min, number(order.createdAt) || now), now)
  const logOldest = logs.reduce((min, log) => Math.min(min, number(log.createdAt) || now), now)
  const salesFrom = orders.length >= 1000 ? nextDay(dayKey(salesOldest)) : dayKey(state.createdAt || now)
  const inventoryFrom = logs.length >= 800 ? nextDay(dayKey(logOldest)) : dayKey(state.createdAt || now)
  const days = Object.create(null)
  function target(timestamp) {
    const key = dayKey(timestamp || now)
    return days[key] || (days[key] = newDay(key))
  }
  orders.forEach((order) => {
    if (order.status === 'paid') applySale(target(order.createdAt), order, 1)
    if (order.status === 'void' && order.voidedAt) {
      const voids = target(order.voidedAt).voids
      voids.count++
      voids.amount += number(order.receivable)
    }
  })
  logs.forEach((log) => applyLog(target(log.createdAt), log))
  meta = { version: 1, revision: 0, days: Object.keys(days).sort(),
    salesFrom, inventoryFrom,
    receiptsFrom: orders.length ? nextDay(dayKey(now)) : dayKey(state.createdAt || now),
    credit: creditFromOrders(orders, orders.length < 1000),
    createdAt: now }
  healthy = storage.set(PENDING_KEY, { migration: true }) &&
    Object.keys(days).every((key) => storage.set(DAY_PREFIX + key, days[key])) &&
    storage.set(META_KEY, meta)
  if (healthy) storage.remove(PENDING_KEY)
  state.reportRevision = 0
  return status()
}

function recordOrder(state, order) {
  return saveMutation(state, dayKey(order.createdAt), (day) => {
    applySale(day, order, 1)
    if (order.payMethod === 'credit' && order.status === 'paid' && !order.settled) {
      adjustCredit(Math.max(0, number(order.receivable)), 1)
    }
  })
}

function recordVoid(state, order) {
  const salesSaved = saveMutation(state, dayKey(order.createdAt), (day) => {
    applySale(day, order, -1)
    if (order.payMethod === 'credit' && !order.settled) {
      adjustCredit(-Math.max(0, number(order.receivable)), -1)
    }
  })
  if (!salesSaved) return false
  return saveMutation(state, dayKey(order.voidedAt), (day) => {
    day.voids.count++
    day.voids.amount += number(order.receivable)
  })
}

function recordReceipt(state, amount, at, creditDelta) {
  return saveMutation(state, dayKey(at), (day) => {
    day.receipts += Math.round(number(amount))
    if (creditDelta) adjustCredit(creditDelta.amount, creditDelta.count)
  })
}

function creditSummary() {
  if (!meta || !healthy || !meta.credit || !meta.credit.complete) {
    return { complete: false, reason: '历史未收赊账数据不足' }
  }
  return { complete: true, amount: meta.credit.amount, count: meta.credit.count }
}

function recordLog(state, log) {
  return saveMutation(state, dayKey(log.createdAt), (day) => applyLog(day, log))
}

function status() {
  return Object.assign({ healthy }, meta || {})
}

function getDays(from, to) {
  if (!meta || !healthy) return { complete: false, reason: '本地统计账簿不可用', days: [] }
  const first = dayKey(from)
  const last = dayKey(Math.max(from, to - 1))
  const days = []
  for (const key of meta.days.filter((item) => item >= first && item <= last).sort()) {
    const day = dayFor(key)
    if (!day) return { complete: false, salesComplete: false,
      inventoryComplete: false, receiptsComplete: false,
      reason: '本地统计记录缺失', coverage: status(), days: [] }
    days.push(day)
  }
  return {
    complete: first >= meta.salesFrom,
    salesComplete: first >= meta.salesFrom,
    inventoryComplete: first >= meta.inventoryFrom,
    receiptsComplete: first >= meta.receiptsFrom,
    coverage: status(),
    days
  }
}

function clear() {
  const previous = meta || storage.get(META_KEY, null)
  ;((previous && previous.days) || []).forEach((key) => storage.remove(DAY_PREFIX + key))
  storage.remove(META_KEY)
  storage.remove(PENDING_KEY)
  meta = null
  healthy = true
}

function invalidate() {
  healthy = false
}

module.exports = { dayKey, initialize, recordOrder, recordVoid, recordReceipt,
  recordLog, getDays, creditSummary, status, clear, invalidate }
