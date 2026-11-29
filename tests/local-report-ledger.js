const assert = require('assert')

function run() {
  const previousWx = global.wx
  const memory = Object.create(null)
  global.wx = {
    getStorageSync(key) { return memory[key] === undefined ? undefined : JSON.parse(JSON.stringify(memory[key])) },
    setStorageSync(key, value) { memory[key] = JSON.parse(JSON.stringify(value)) },
    removeStorageSync(key) { delete memory[key] }
  }
  try {
    delete require.cache[require.resolve('../core/local-report')]
    const report = require('../core/local-report')
    const createdAt = Date.now()
    const state = { createdAt, orders: [], logs: [] }
    assert.strictEqual(report.initialize(state).healthy, true)
    const order = {
      id: 'order_1', createdAt, status: 'paid', receivable: 120,
      originalAmount: 150, itemDiscount: 20, orderDiscount: 10, roundOff: 0,
      itemCount: 2, costTotal: 50, payMethod: 'cash',
      items: [
        { goodsId: 'g1', name: '旧名称', categoryId: 'c1', categoryName: '旧分类', qty: 1, lineOriginal: 100, linePaid: 80, lineCost: 30 },
        { goodsId: 'g2', name: '赠品', categoryId: 'c2', categoryName: '赠品', qty: 1, lineOriginal: 50, linePaid: 40, lineCost: 20 }
      ]
    }
    assert.strictEqual(report.recordOrder(state, order), true)
    assert.strictEqual(report.recordReceipt(state, 120, createdAt), true)
    const first = report.getDays(createdAt, createdAt + 1)
    assert.strictEqual(first.salesComplete, true)
    assert.strictEqual(first.days[0].sales.turnover, 120)
    assert.strictEqual(first.days[0].sales.orders, 1)
    assert.strictEqual(first.days[0].receipts, 120)
    assert.strictEqual(Object.values(first.days[0].sales.goods).reduce((sum, row) => sum + row.amount, 0), 120)
    assert.strictEqual(Object.values(first.days[0].sales.categories).reduce((sum, row) => sum + row.amount, 0), 120)
    assert.strictEqual(Object.values(first.days[0].sales.goods).reduce((sum, row) => sum + row.discount, 0),
      first.days[0].sales.discount)
    order.voidedAt = createdAt
    assert.strictEqual(report.recordVoid(state, order), true)
    const afterVoid = report.getDays(createdAt, createdAt + 1).days[0]
    assert.strictEqual(afterVoid.sales.turnover, 0)
    assert.strictEqual(afterVoid.sales.orders, 0)
    assert.strictEqual(afterVoid.voids.count, 1)
    assert.strictEqual(afterVoid.receipts, 120, '撤单不代表退款，不能扣实收')
    const credit = Object.assign({}, order, { id: 'credit_1', status: 'paid',
      payMethod: 'credit', receivable: 75, settled: false })
    assert.strictEqual(report.recordOrder(state, credit), true)
    assert.deepStrictEqual(report.creditSummary(), { complete: true, amount: 75, count: 1 })
    assert.strictEqual(report.recordReceipt(state, 75, createdAt,
      { amount: -75, count: -1 }), true)
    assert.deepStrictEqual(report.creditSummary(), { complete: true, amount: 0, count: 0 })
    assert.strictEqual(report.recordReceipt(state, -75, createdAt,
      { amount: 75, count: 1 }), true)
    assert.deepStrictEqual(report.creditSummary(), { complete: true, amount: 75, count: 1 })
    credit.voidedAt = createdAt
    assert.strictEqual(report.recordVoid(state, credit), true)
    assert.deepStrictEqual(report.creditSummary(), { complete: true, amount: 0, count: 0 })
    const typeLog = { createdAt, type: '__proto__', delta: 1, amount: 10 }
    assert.strictEqual(report.recordLog(state, typeLog), true)
    assert.strictEqual(Object.prototype.amount, undefined, '恶意类型不能污染原型')
    const coreRevision = state.reportRevision
    delete require.cache[require.resolve('../core/local-report')]
    const restored = require('../core/local-report')
    assert.strictEqual(restored.initialize({ reportRevision: coreRevision }).healthy, true)
    assert.strictEqual(restored.initialize({ reportRevision: coreRevision - 1 }).healthy, false)
    assert.strictEqual(restored.initialize({ reportRevision: coreRevision }).healthy, true)
    delete memory['stall:local_report_day_v1_' + report.dayKey(createdAt)]
    const missingDay = restored.getDays(createdAt, createdAt + 1)
    assert.strictEqual(missingDay.complete, false, '已登记日期的记录缺失必须判为不完整')
    assert.strictEqual(missingDay.salesComplete, false)
    assert.strictEqual(restored.status().healthy, false)
    restored.clear()
    const old = { createdAt, orders: Array.from({ length: 1000 }, (_, index) => ({
      id: 'old_' + index, createdAt, payMethod: 'credit', status: 'paid',
      receivable: 1, settled: false, items: [] })), logs: [] }
    assert.strictEqual(restored.initialize(old).healthy, true)
    assert.strictEqual(restored.creditSummary().complete, false,
      '已达到订单缓存上限时，不能将缓存内未收款冒充完整余额')
    restored.clear()
    const analytics = require('../core/report-analytics')
    assert.deepStrictEqual(analytics.compare({ turnover: 150 }, { turnover: 100 }, 'turnover'),
      { delta: 50, percent: 50 }, '完整汇总对象没有 complete 字段时环比仍须计算')
    assert.strictEqual(analytics.compare({ turnover: 150 }, null, 'turnover'), null)
  } finally {
    global.wx = previousWx
  }
}

module.exports = { run }
