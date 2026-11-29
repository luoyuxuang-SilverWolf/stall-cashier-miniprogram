// 每日汇总只存经营指标，不存顾客、收款码或订单明细。金额单位始终是分。
const DAY = 86400000

function dayKey(at) {
  return new Date(Number(at) + 8 * 3600000).toISOString().slice(0, 10)
}
function dayStart(key) { return Date.parse(key + 'T00:00:00Z') - 8 * 3600000 }
function n(value) { return Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0 }
function map() { return Object.create(null) }
function slot(target, key, seed) {
  const safe = String(key)
  if (!Object.prototype.hasOwnProperty.call(target, safe)) target[safe] = Object.assign({}, seed)
  return target[safe]
}
function allocate(total, weights) {
  const out = weights.map(() => 0)
  const sum = weights.reduce((a, b) => a + Math.max(0, b), 0)
  if (!total || !weights.length) return out
  // 历史异常订单的行金额可能全为零；此时按行均分，仍保证汇总不丢分。
  const raw = weights.map((w) => total * (sum ? Math.max(0, w) / sum : 1 / weights.length))
  let remaining = total
  raw.forEach((value, i) => { out[i] = Math.floor(value); remaining -= out[i] })
  raw.map((value, i) => ({ i, fraction: value - out[i] }))
    .sort((a, b) => b.fraction - a.fraction || a.i - b.i)
    .forEach((value) => { if (remaining > 0) { out[value.i]++; remaining-- } })
  return out
}
function emptySummary() {
  return { turnover: 0, original: 0, discount: 0, roundOff: 0, orderCount: 0,
    itemCount: 0, cost: 0, missingCost: 0, receipts: 0, voidCount: 0, voidAmount: 0,
    pays: map(), goods: map(), categories: map(), movements: map() }
}
function emptyDay(key) { return { day: key, store: emptySummary(), cashiers: map() } }
function cashier(day, operator) { return slot(day.cashiers, String(operator || 'unknown'), emptySummary()) }
function saleTo(summary, order) {
  summary.turnover += n(order.receivable)
  summary.original += n(order.originalAmount)
  summary.discount += n(order.itemDiscount) + n(order.orderDiscount)
  summary.roundOff += n(order.roundOff)
  summary.orderCount++
  summary.itemCount += n(order.itemCount)
  if (order.costTotal === null || order.costTotal === undefined) summary.missingCost++
  else summary.cost += n(order.costTotal)
  const pay = slot(summary.pays, String(order.payMethod || 'other'), { amount: 0, count: 0 })
  pay.amount += n(order.receivable); pay.count++
  const items = Array.isArray(order.items) ? order.items : []
  // 以订单最终应收额为准。历史订单的逐行折扣字段可能不完整，
  // 不能让商品、分类汇总与账本成交额产生差额。
  const adjustment = items.reduce((sum, item) => sum + n(item.linePaid), 0) - n(order.receivable)
  const split = allocate(Math.abs(adjustment), items.map((item) => n(item.linePaid)))
  const roundOff = n(order.roundOff)
  const roundSplit = allocate(Math.abs(roundOff), items.map((item) => n(item.linePaid)))
  let itemAmount = 0
  let itemDiscount = 0
  let itemCost = 0
  items.forEach((item, i) => {
    const goodsId = String(item.goodsId || 'unknown')
    const name = String(item.name || '未命名商品').slice(0, 40)
    const categoryId = String(item.categoryId || 'history_unknown')
    const categoryName = String(item.categoryName || '历史分类未知').slice(0, 40)
    const revenue = n(item.linePaid) - Math.sign(adjustment) * split[i]
    const discount = n(item.lineOriginal) - revenue - Math.sign(roundOff) * roundSplit[i]
    itemAmount += revenue
    itemDiscount += discount
    if (item.lineCost !== null && item.lineCost !== undefined) itemCost += n(item.lineCost)
    const goods = slot(summary.goods, JSON.stringify([goodsId, name, categoryId, categoryName]),
      { goodsId, name, categoryId, categoryName, qty: 0, amount: 0, discount: 0, cost: 0, missingCost: 0 })
    const category = slot(summary.categories, JSON.stringify([categoryId, categoryName]),
      { categoryId, name: categoryName, qty: 0, amount: 0, discount: 0, cost: 0, missingCost: 0 })
    ;[goods, category].forEach((row) => {
      row.qty += n(item.qty); row.amount += revenue; row.discount += discount
      if (item.lineCost === null || item.lineCost === undefined) row.missingCost++
      else row.cost += n(item.lineCost)
    })
  })
  const amountGap = n(order.receivable) - itemAmount
  const discountGap = n(order.itemDiscount) + n(order.orderDiscount) - itemDiscount
  const costKnown = order.costTotal !== null && order.costTotal !== undefined
  const costGap = costKnown ? n(order.costTotal) - itemCost : 0
  if (amountGap || discountGap || costGap || (!items.length && !costKnown)) {
    const goods = slot(summary.goods, 'unallocated_adjustment',
      { goodsId: '', name: '未分摊调整', categoryId: 'unallocated_adjustment',
        categoryName: '未分摊调整', qty: 0, amount: 0, discount: 0,
        cost: 0, missingCost: 0 })
    goods.amount += amountGap; goods.discount += discountGap; goods.cost += costGap
    if (!items.length && !costKnown) goods.missingCost++
    const category = slot(summary.categories, 'unallocated_adjustment',
      { categoryId: 'unallocated_adjustment', name: '未分摊调整', qty: 0,
        amount: 0, discount: 0, cost: 0, missingCost: 0 })
    category.amount += amountGap; category.discount += discountGap; category.cost += costGap
    if (!items.length && !costKnown) category.missingCost++
  }
}
function addOrder(day, order) {
  if (order.status !== 'paid') return
  saleTo(day.store, order)
  const own = cashier(day, order.operator)
  own.name = String(order.operatorName || own.name || '').slice(0, 20)
  saleTo(own, order)
}
function addVoid(day, order) {
  if (order.status !== 'void' || dayKey(order.voidedAt) !== day.day) return
  ;[day.store, cashier(day, order.operator)].forEach((summary) => {
    summary.voidCount++; summary.voidAmount += n(order.receivable)
  })
}
function addPayment(day, event) {
  const amount = n(event.amount)
  day.store.receipts += amount
  cashier(day, event.cashier).receipts += amount
}
function addMovement(day, outbox) {
  ;(outbox.events || []).forEach((event) => {
    const type = String(event.type || outbox.action || 'other')
    const goodsId = String(event.goodsId || 'unknown')
    const name = String(event.name || '未命名商品').slice(0, 40)
    const categoryId = String(event.categoryId || 'history_unknown')
    const categoryName = String(event.categoryName || '历史分类未知').slice(0, 40)
    const qty = n(event.qtyDelta)
    const amount = n(event.valueDelta)
    ;[day.store, cashier(day, outbox.operator)].forEach((summary) => {
      const row = slot(summary.movements,
        JSON.stringify([type, goodsId, name, categoryId, categoryName]),
        { type, goodsId, name, categoryId, categoryName, qty: 0, amount: 0, count: 0 })
      row.qty += qty; row.amount += amount; row.count++
    })
  })
}
function mergeRows(target, source) {
  if (source.name) target.name = source.name
  ;['turnover','original','discount','roundOff','orderCount','itemCount','cost','missingCost',
    'receipts','voidCount','voidAmount'].forEach((key) => { target[key] += n(source[key]) })
  ;['pays','goods','categories','movements'].forEach((kind) => {
    Object.keys(source[kind] || {}).forEach((key) => {
      const row = source[kind][key]
      if (!Object.prototype.hasOwnProperty.call(target[kind], key)) {
        target[kind][key] = Object.assign({}, row)
        return
      }
      const dest = target[kind][key]
      ;['amount','count','qty','discount','cost','missingCost'].forEach((field) => {
        if (Object.prototype.hasOwnProperty.call(row, field)) {
          dest[field] = n(dest[field]) + n(row[field])
        }
      })
    })
  })
}
function mergeDays(days) {
  const result = emptyDay('range')
  ;(days || []).forEach((day) => {
    mergeRows(result.store, day.store)
    Object.keys(day.cashiers || {}).forEach((key) => mergeRows(cashier(result, key), day.cashiers[key]))
  })
  return result
}
module.exports = { DAY, dayKey, dayStart, emptyDay, emptySummary, addOrder, addVoid,
  addPayment, addMovement, mergeDays }
