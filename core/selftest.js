// =====================================================================
// 计算引擎自检：把方案附录 A 的算例变成可执行断言
// 作为「设置 → 小程序自检」中的核心计算项目运行，不需要外部测试框架
// =====================================================================

const calc = require('./calc')

function caseA01() {
  const r = calc.calcOrder({
    items: [
      { name: '烤肠', price: 500, qty: 2, cost: 200, discountType: 'none' },
      { name: '柠檬茶', price: 800, qty: 3, cost: 300, discountType: 'percent', discountValue: 50 }
    ],
    orderDiscountType: 'percent',
    orderDiscountValue: 90,
    roundOffRule: 'floor_yuan',
    paidAmount: 2000
  })
  return [
    ['原价合计', r.originalAmount, 3400],
    ['单品优惠', r.itemDiscount, 1200],
    ['整单优惠', r.orderDiscount, 220],
    ['抹零', r.roundOff, 80],
    ['应收', r.receivable, 1900],
    ['找零', r.change, 100],
    ['成本', r.cost, 1300],
    ['毛利', r.profit, 600],
    ['金额恒等式', r.checksum, 0]
  ]
}

function caseA02() {
  const r = calc.calcOrder({
    items: [{ price: 500, qty: 3, cost: 200, discountType: 'none' }],
    paidAmount: 2000
  })
  return [
    ['应收', r.receivable, 1500],
    ['找零', r.change, 500]
  ]
}

function caseA03() {
  const r = calc.calcOrder({
    items: [{ price: 10000, qty: 1, cost: null, discountType: 'none' }],
    orderDiscountType: 'percent',
    orderDiscountValue: 80
  })
  return [['应收', r.receivable, 8000]]
}

function caseA04() {
  const r = calc.calcOrder({
    items: [{ price: 6800, qty: 1, cost: null, discountType: 'none' }],
    orderDiscountType: 'deduct',
    orderDiscountValue: 500
  })
  return [['应收', r.receivable, 6300]]
}

function caseA05() {
  const base = [{ price: 1234, qty: 1, cost: null, discountType: 'none' }]
  const a = calc.calcOrder({ items: base, roundOffRule: 'round_yuan' })
  const b = calc.calcOrder({ items: base, roundOffRule: 'ceil_yuan' })
  const c = calc.calcOrder({ items: base, roundOffRule: 'floor_yuan' })
  const d = calc.calcOrder({ items: base, roundOffRule: 'round_jiao' })
  return [
    ['四舍五入到元', a.receivable, 1200],
    ['进位到元', b.receivable, 1300],
    ['进位抹零值', b.roundOff, -66],
    ['抹零到元', c.receivable, 1200],
    ['四舍五入到角', d.receivable, 1230]
  ]
}

function caseA06() {
  const r = calc.calcOrder({
    items: [
      { price: 333, qty: 1, cost: null, discountType: 'none' },
      { price: 333, qty: 1, cost: null, discountType: 'none' },
      { price: 333, qty: 1, cost: null, discountType: 'none' }
    ],
    orderDiscountType: 'deduct',
    orderDiscountValue: 100
  })
  let sumAlloc = 0
  r.items.forEach((it) => {
    sumAlloc += it.lineDiscount
  })
  return [
    ['分摊合计', sumAlloc, 100],
    ['应收', r.receivable, 899],
    ['金额恒等式', r.checksum, 0]
  ]
}

function caseA07() {
  const r = calc.calcOrder({
    items: [{ price: 800, qty: 2, cost: 300, discountType: 'fixed_price', discountValue: 500 }]
  })
  return [
    ['行小计', r.subtotal, 1000],
    ['单品优惠', r.itemDiscount, 600]
  ]
}

function caseA08() {
  const r = calc.calcOrder({
    items: [{ price: 4500, qty: 1, cost: null, discountType: 'none' }],
    orderDiscountType: 'manual',
    orderDiscountValue: 4000
  })
  return [
    ['整单优惠', r.orderDiscount, 500],
    ['应收', r.receivable, 4000]
  ]
}

function caseA09() {
  const r = calc.calcOrder({
    items: [{ price: 800, qty: 2.3, cost: null, discountType: 'none' }]
  })
  return [['应收（8元/斤 × 2.3斤）', r.receivable, 1840]]
}

function caseA10() {
  const r = calc.calcOrder({
    items: [{ price: 2000, qty: 1, cost: null, discountType: 'none' }],
    orderDiscountType: 'manual',
    orderDiscountValue: 0
  })
  return [['赠送应收', r.receivable, 0]]
}

function caseA13() {
  const r = calc.calcOrder({
    items: [{ price: 500, qty: 2, cost: null, discountType: 'none' }]
  })
  return [
    ['成本应为 null', r.cost === null, true],
    ['毛利应为 null', r.profit === null, true]
  ]
}

function caseA14() {
  const r = calc.calcOrder({
    items: [{ price: 199999, qty: 3, cost: null, discountType: 'none' }],
    orderDiscountType: 'percent',
    orderDiscountValue: 90
  })
  return [
    ['原价', r.originalAmount, 599997],
    ['应收', r.receivable, 539997]
  ]
}

const CASES = [
  { id: 'A-01', name: '单品折扣 + 整单折扣 + 抹零 + 找零', run: caseA01 },
  { id: 'A-02', name: '纯按件', run: caseA02 },
  { id: 'A-03', name: '整单 8 折', run: caseA03 },
  { id: 'A-04', name: '满 50 减 5', run: caseA04 },
  { id: 'A-05', name: '抹零四种规则', run: caseA05 },
  { id: 'A-06', name: '分摊尾差不能丢 1 分', run: caseA06 },
  { id: 'A-07', name: '一口价促销', run: caseA07 },
  { id: 'A-08', name: '手动改总价', run: caseA08 },
  { id: 'A-09', name: '计算层小数兼容（业务入口禁用）', run: caseA09 },
  { id: 'A-10', name: '全额折扣（赠送）', run: caseA10 },
  { id: 'A-13', name: '成本缺失时毛利为 null', run: caseA13 },
  { id: 'A-14', name: '大额精度', run: caseA14 }
]

function run() {
  let passed = 0
  const failures = []
  let assertions = 0

  CASES.forEach((c) => {
    try {
      const checks = c.run()
      let bad = []
      checks.forEach((pair) => {
        assertions++
        const label = pair[0]
        const actual = pair[1]
        const expected = pair[2]
        if (actual !== expected) {
          bad.push(label + ' 期望 ' + expected + ' 实际 ' + actual)
        }
      })
      if (bad.length) {
        failures.push(c.id + ' ' + c.name + '：' + bad.join('；'))
      } else {
        passed++
      }
    } catch (e) {
      failures.push(c.id + ' ' + c.name + '：运行出错 ' + (e && e.message))
    }
  })

  return {
    total: CASES.length,
    passed,
    assertions,
    failures
  }
}

module.exports = { run, CASES }
