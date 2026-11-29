// =====================================================================
// 计算引擎（纯函数，不依赖任何 wx API，可单独跑单测）
//
// 固定计算顺序，不允许分支：
//   ① 单价 -> ② 行小计（单品优惠） -> ③ 整单优惠（按比例分摊到行）
//   -> ④ 抹零（只影响应收，不分摊） -> ⑤ 支付（找零） -> ⑥ 核算（成本/毛利）
// =====================================================================

const DISCOUNT_NONE = 'none'
const DISCOUNT_PERCENT = 'percent' // 折扣率，value = 50 表示 5 折
const DISCOUNT_FIXED = 'fixed_price' // 一口价，value = 单件价格（分）
const DISCOUNT_DEDUCT = 'deduct' // 每件立减，value = 金额（分）

const ORDER_DISCOUNT_NONE = 'none'
const ORDER_DISCOUNT_PERCENT = 'percent' // 整单折扣率，value = 90 表示 9 折
const ORDER_DISCOUNT_DEDUCT = 'deduct' // 整单立减（元）
const ORDER_DISCOUNT_MANUAL = 'manual' // 手动改总价，value = 目标总价（分）

/** 纯计算层保留两位小数兼容；当前业务入口会在调用前强制整数数量。 */
function roundQty(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function sumQty(items) {
  const total = items.reduce((acc, it) => acc + (Number(it.qty) || 0), 0)
  return roundQty(total)
}

/**
 * 计算单行
 * line: { price 单价(分), qty 数量, cost 成本单价(分)|null,
 *         discountType, discountValue }
 */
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
    // 参数不合法时退回「不打折」，绝不静默算成 0 元
    type = DISCOUNT_NONE
    value = 0
  }

  if (subtotal < 0) subtotal = 0
  if (subtotal > original) subtotal = original

  const costUnit =
    line.cost === null || line.cost === undefined || line.cost === ''
      ? null
      : Math.round(Number(line.cost))
  const cost = costUnit === null ? null : Math.round(costUnit * qty)

  return {
    qty,
    price,
    original,
    subtotal,
    discount: original - subtotal,
    discountType: type,
    discountValue: value,
    costUnit,
    cost
  }
}

/**
 * 最大余数法把整单优惠分摊到各行，保证 Σ = total，一分不差
 */
function allocate(total, weights) {
  const n = weights.length
  const result = new Array(n).fill(0)
  if (total <= 0 || n === 0) return result

  let sumW = 0
  for (let i = 0; i < n; i++) sumW += weights[i]
  if (sumW <= 0) return result

  const raw = weights.map((w) => (total * w) / sumW)
  let used = 0
  for (let i = 0; i < n; i++) {
    result[i] = Math.floor(raw[i])
    used += result[i]
  }

  let remain = total - used
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)

  let k = 0
  while (remain > 0) {
    result[order[k % n].i] += 1
    k++
    remain--
  }
  return result
}

/**
 * 整单优惠金额
 */
function calcOrderDiscount(opt, subtotal) {
  const type = opt.orderDiscountType || ORDER_DISCOUNT_NONE
  const value = Math.round(Number(opt.orderDiscountValue) || 0)
  if (subtotal <= 0 || type === ORDER_DISCOUNT_NONE) return 0

  let d = 0
  if (type === ORDER_DISCOUNT_PERCENT) {
    const v = value > 0 && value <= 100 ? value : 100
    d = subtotal - Math.round((subtotal * v) / 100)
  } else if (type === ORDER_DISCOUNT_DEDUCT) {
    d = value
  } else if (type === ORDER_DISCOUNT_MANUAL) {
    d = subtotal - value
  }

  if (d < 0) d = 0
  if (d > subtotal) d = subtotal
  return d
}

/**
 * 抹零金额：正数 = 让利（少收），负数 = 进位（多收）
 * rule: none | round_yuan | ceil_yuan | floor_yuan | round_jiao | floor_jiao | custom
 */
function calcRoundOff(rule, due, customValue) {
  if (!rule || rule === 'none' || due <= 0) return 0

  let target = due
  if (rule === 'round_yuan') target = Math.round(due / 100) * 100
  else if (rule === 'ceil_yuan') target = Math.ceil(due / 100) * 100
  else if (rule === 'floor_yuan') target = Math.floor(due / 100) * 100
  else if (rule === 'round_jiao') target = Math.round(due / 10) * 10
  else if (rule === 'floor_jiao') target = Math.floor(due / 10) * 10
  else if (rule === 'custom') target = due - Math.max(0, Math.round(Number(customValue) || 0))

  return due - target
}

/**
 * 主计算
 * input: {
 *   items: [{ price, qty, cost, discountType, discountValue, ...任意业务字段 }],
 *   orderDiscountType, orderDiscountValue,
 *   roundOffRule, roundOffValue,
 *   paidAmount  // 可选，现金实收
 * }
 */
function calcOrder(input) {
  const rawItems = input.items || []

  const items = rawItems.map((raw) => {
    const c = calcLine(raw)
    // 保留业务字段（goodsId / name / unit 等），叠加计算结果
    return Object.assign({}, raw, c)
  })

  const originalAmount = items.reduce((a, l) => a + l.original, 0)
  const itemDiscount = items.reduce((a, l) => a + l.discount, 0)
  const subtotal = originalAmount - itemDiscount

  const orderDiscount = calcOrderDiscount(input, subtotal)
  const alloc = allocate(
    orderDiscount,
    items.map((l) => l.subtotal)
  )

  let costTotal = 0
  let missingCost = false

  items.forEach((l, i) => {
    l.lineDiscount = alloc[i]
    l.paid = l.subtotal - alloc[i]
    if (l.cost === null) {
      missingCost = true
      l.profit = null
    } else {
      l.profit = l.paid - l.cost
      costTotal += l.cost
    }
  })

  const due = items.reduce((a, l) => a + l.paid, 0)
  const roundOff = calcRoundOff(input.roundOffRule, due, input.roundOffValue)
  const receivable = due - roundOff

  const cost = missingCost ? null : costTotal
  const profit = cost === null ? null : receivable - cost
  const profitRate = profit === null || receivable <= 0 ? null : profit / receivable

  const paidAmount =
    input.paidAmount === null || input.paidAmount === undefined
      ? null
      : Math.round(Number(input.paidAmount))
  const change = paidAmount === null ? null : paidAmount - receivable

  // 恒等式校验：应恒为 0
  const checksum =
    originalAmount - itemDiscount - orderDiscount - roundOff - receivable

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
    paidAmount,
    change,
    cost,
    profit,
    profitRate,
    missingCost,
    checksum,
    ok: checksum === 0 && receivable >= 0
  }
}

/** 折扣率展示：50 -> "5"，75 -> "7.5" */
function percentText(value) {
  const n = Math.round(Number(value) || 0)
  if (n % 10 === 0) return String(n / 10)
  return (n / 10).toFixed(1)
}

/** 单品优惠文案 */
function discountLabel(type, value) {
  if (!type || type === DISCOUNT_NONE) return ''
  if (type === DISCOUNT_PERCENT) return percentText(value) + '折'
  if (type === DISCOUNT_FIXED) return '一口价 ' + (Math.round(value) / 100)
  if (type === DISCOUNT_DEDUCT) return '减 ' + (Math.round(value) / 100)
  return ''
}

/** 整单优惠文案 */
function orderDiscountLabel(type, value) {
  if (!type || type === ORDER_DISCOUNT_NONE) return '不打折'
  if (type === ORDER_DISCOUNT_PERCENT) return percentText(value) + ' 折'
  if (type === ORDER_DISCOUNT_DEDUCT) return '立减 ' + Math.round(value) / 100
  if (type === ORDER_DISCOUNT_MANUAL) return '改为 ' + Math.round(value) / 100
  return '不打折'
}

/** 抹零规则文案 */
function roundOffLabel(rule) {
  const map = {
    none: '不抹零',
    round_jiao: '四舍五入到角',
    floor_jiao: '抹分到角',
    floor_yuan: '抹零到元',
    round_yuan: '四舍五入到元',
    ceil_yuan: '进位到元',
    custom: '自定义'
  }
  return map[rule] || '不抹零'
}

module.exports = {
  DISCOUNT_NONE,
  DISCOUNT_PERCENT,
  DISCOUNT_FIXED,
  DISCOUNT_DEDUCT,
  ORDER_DISCOUNT_NONE,
  ORDER_DISCOUNT_PERCENT,
  ORDER_DISCOUNT_DEDUCT,
  ORDER_DISCOUNT_MANUAL,
  roundQty,
  calcLine,
  allocate,
  calcOrderDiscount,
  calcRoundOff,
  calcOrder,
  percentText,
  discountLabel,
  orderDiscountLabel,
  roundOffLabel
}
