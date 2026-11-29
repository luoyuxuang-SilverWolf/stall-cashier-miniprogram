const localReport = require('./local-report')
const DAY = 86400000

function dayKey(at) { return localReport.dayKey(at) }
function dayStart(key) { return Date.parse(key + 'T00:00:00Z') - 8 * 3600000 }
function newSummary() {
  return { turnover: 0, original: 0, discount: 0, roundOff: 0,
    orderCount: 0, itemCount: 0, cost: 0, missingCost: 0, receipts: 0,
    voidCount: 0, voidAmount: 0, pays: [], goods: [], categories: [], movements: [] }
}
function mergeRows(target, source, keys) {
  const byKey = Object.create(null)
  target.forEach((row) => { byKey[JSON.stringify(keys.map((key) => row[key]))] = row })
  source.forEach((row) => {
    const key = JSON.stringify(keys.map((field) => row[field]))
    if (!byKey[key]) { byKey[key] = Object.assign({}, row); target.push(byKey[key]); return }
    const own = byKey[key]
    ;['amount','count','qty','discount','cost','missingCost'].forEach((field) => {
      if (row[field] !== undefined) own[field] = (Number(own[field]) || 0) + (Number(row[field]) || 0)
    })
  })
}
function fromLocalDay(raw, receiptsComplete) {
  const sales = raw && raw.sales || {}
  const out = newSummary()
  out.turnover = Number(sales.turnover) || 0
  out.original = Number(sales.original) || 0
  out.discount = Number(sales.discount) || 0
  out.roundOff = Number(sales.roundOff) || 0
  out.orderCount = Number(sales.orders) || 0
  out.itemCount = Number(sales.items) || 0
  out.missingCost = Number(sales.missingCost) || 0
  out.cost = out.missingCost ? null : Number(sales.cost) || 0
  out.profit = out.missingCost ? null : out.turnover - out.cost
  out.receipts = receiptsComplete ? Number(raw && raw.receipts) || 0 : null
  out.voidCount = Number(raw && raw.voids && raw.voids.count) || 0
  out.voidAmount = Number(raw && raw.voids && raw.voids.amount) || 0
  out.pays = Object.keys(sales.pays || {}).map((key) => Object.assign({ key }, sales.pays[key]))
  out.goods = Object.values(sales.goods || {})
  out.categories = Object.values(sales.categories || {})
  out.movements = Object.keys(raw && raw.movements || {}).map((key) =>
    Object.assign({ type: key }, raw.movements[key]))
  return out
}
function localRange(from, to) {
  const result = localReport.getDays(from, to)
  if (!result.salesComplete) return { complete: false,
    reason: result.reason || '历史数据不足', coverage: result.coverage || null, from, to }
  const receiptsComplete = result.receiptsComplete === true
  const byKey = Object.create(null)
  result.days.forEach((day) => { byKey[day.day] = day })
  const days = []
  const total = newSummary()
  for (let at = from; at < to; at += DAY) {
    const date = dayKey(at)
    const part = fromLocalDay(byKey[date], receiptsComplete)
    days.push({ day: date, store: part, my: part })
    ;['turnover','original','discount','roundOff','orderCount','itemCount','missingCost',
      'voidCount','voidAmount'].forEach((field) => { total[field] += part[field] })
    if (part.cost !== null) total.cost += part.cost
    if (part.receipts !== null) total.receipts += part.receipts
    mergeRows(total.pays, part.pays, ['key'])
    mergeRows(total.goods, part.goods, ['goodsId','name','categoryId','categoryName'])
    mergeRows(total.categories, part.categories, ['categoryId','name'])
    mergeRows(total.movements, part.movements,
      ['type','goodsId','name','categoryId','categoryName'])
  }
  if (total.missingCost) total.cost = null
  total.profit = total.cost === null ? null : total.turnover - total.cost
  if (!receiptsComplete) total.receipts = null
  return { complete: true, receiptsComplete, inventoryComplete: result.inventoryComplete,
    from, to, generatedAt: Date.now(),
    coverage: result.coverage, scope: 'mine', store: total, my: total, days }
}
function yearAgoRange(from, to) {
  function yearAgo(key) {
    const year = Number(key.slice(0, 4)) - 1
    const previous = String(year) + key.slice(4)
    return dayKey(dayStart(previous)) === previous ? dayStart(previous) : null
  }
  const a = yearAgo(dayKey(from))
  const b = yearAgo(dayKey(to))
  return a === null || b === null || b - a !== to - from ? null : { from: a, to: b }
}
function compare(current, previous, field) {
  if (!current || !previous || current.complete === false || previous.complete === false ||
      current[field] === null || previous[field] === null ||
      current[field] === undefined || previous[field] === undefined) return null
  const now = Number(current[field])
  const old = Number(previous[field])
  if (!Number.isFinite(now) || !Number.isFinite(old)) return null
  return { delta: now - old, percent: old === 0 ? null : Math.round((now - old) * 10000 / Math.abs(old)) / 100 }
}
module.exports = { DAY, dayKey, dayStart, localRange, yearAgoRange, compare,
  localCreditSummary: localReport.creditSummary }
