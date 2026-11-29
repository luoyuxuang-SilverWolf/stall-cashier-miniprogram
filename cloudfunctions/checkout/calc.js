// 云端金额计算引擎。
// 与小程序 core/calc.js 保持相同的金额语义；云端只接收业务意图，
// 所有金额字段都由这里重新生成，客户端计算结果只用于一致性提示。

const DISCOUNT_NONE = 'none'
const DISCOUNT_PERCENT = 'percent'
const DISCOUNT_FIXED = 'fixed_price'
const DISCOUNT_DEDUCT = 'deduct'

const ORDER_DISCOUNT_NONE = 'none'
const ORDER_DISCOUNT_PERCENT = 'percent'
const ORDER_DISCOUNT_DEDUCT = 'deduct'
const ORDER_DISCOUNT_MANUAL = 'manual'

function roundQty(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function sumQty(items) {
  return roundQty(items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0))
}

function calcLine(line) {
  const qty = roundQty(line.qty)
  const price = Math.round(Number(line.price) || 0)
  const original = Math.round(price * qty)

  let type = line.discountType || DISCOUNT_NONE
  let value = Math.round(Number(line.discountValue) || 0)
  let subtotal = original

  if (type === DISCOUNT_PERCENT && value > 0 && value <= 100) {
    subtotal = Math.round((original * value) / 100)
  } else if (type === DISCOUNT_FIXED && value >= 0) {
    subtotal = Math.round(value * qty)
  } else if (type === DISCOUNT_DEDUCT && value > 0) {
    subtotal = original - Math.round(value * qty)
  } else {
    type = DISCOUNT_NONE
    value = 0
  }

  if (subtotal < 0) subtotal = 0
  if (subtotal > original) subtotal = original

  return {
    qty,
    price,
    original,
    subtotal,
    discount: original - subtotal,
    discountType: type,
    discountValue: value
  }
}

function allocate(total, weights) {
  const n = weights.length
  const result = new Array(n).fill(0)
  if (total <= 0 || n === 0) return result

  const safeWeights = weights.map((value) => Math.max(0, Number(value) || 0))
  const sum = safeWeights.reduce((acc, value) => acc + value, 0)
  if (sum <= 0) return result

  const raw = safeWeights.map((value) => (total * value) / sum)
  let used = 0
  for (let i = 0; i < n; i++) {
    result[i] = Math.floor(raw[i])
    used += result[i]
  }

  let remain = total - used
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)

  let cursor = 0
  while (remain > 0) {
    result[order[cursor % n].index] += 1
    cursor++
    remain--
  }
  return result
}

function calcOrderDiscount(options, subtotal) {
  const type = options.orderDiscountType || ORDER_DISCOUNT_NONE
  const value = Math.round(Number(options.orderDiscountValue) || 0)
  if (subtotal <= 0 || type === ORDER_DISCOUNT_NONE) return 0

  let discount = 0
  if (type === ORDER_DISCOUNT_PERCENT) {
    const percent = value > 0 && value <= 100 ? value : 100
    discount = subtotal - Math.round((subtotal * percent) / 100)
  } else if (type === ORDER_DISCOUNT_DEDUCT) {
    discount = value
  } else if (type === ORDER_DISCOUNT_MANUAL) {
    discount = subtotal - value
  }

  if (discount < 0) discount = 0
  if (discount > subtotal) discount = subtotal
  return discount
}

function calcRoundOff(rule, due, customValue) {
  if (!rule || rule === 'none' || due <= 0) return 0

  let target = due
  if (rule === 'round_yuan') target = Math.round(due / 100) * 100
  else if (rule === 'ceil_yuan') target = Math.ceil(due / 100) * 100
  else if (rule === 'floor_yuan') target = Math.floor(due / 100) * 100
  else if (rule === 'round_jiao') target = Math.round(due / 10) * 10
  else if (rule === 'floor_jiao') target = Math.floor(due / 10) * 10
  else if (rule === 'custom') {
    target = due - Math.max(0, Math.round(Number(customValue) || 0))
  }
  return due - target
}

function calcOrder(input) {
  const items = (input.items || []).map((raw) => Object.assign({}, raw, calcLine(raw)))
  const originalAmount = items.reduce((sum, item) => sum + item.original, 0)
  const itemDiscount = items.reduce((sum, item) => sum + item.discount, 0)
  const subtotal = originalAmount - itemDiscount
  const orderDiscount = calcOrderDiscount(input, subtotal)
  const allocations = allocate(
    orderDiscount,
    items.map((item) => item.subtotal)
  )

  items.forEach((item, index) => {
    item.lineDiscount = allocations[index]
    item.paid = item.subtotal - allocations[index]
  })

  const due = items.reduce((sum, item) => sum + item.paid, 0)
  const roundOff = calcRoundOff(input.roundOffRule, due, input.roundOffValue)
  const receivable = due - roundOff
  const checksum = originalAmount - itemDiscount - orderDiscount - roundOff - receivable

  return {
    items,
    itemCount: sumQty(items),
    originalAmount,
    itemDiscount,
    subtotal,
    orderDiscount,
    due,
    roundOff,
    receivable,
    checksum,
    ok: checksum === 0 && receivable >= 0
  }
}

module.exports = {
  roundQty,
  allocate,
  calcLine,
  calcOrderDiscount,
  calcRoundOff,
  calcOrder
}
