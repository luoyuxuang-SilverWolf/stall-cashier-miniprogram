const assert = require('assert')
const engine = require('../cloudfunctions/report/daily-engine')

function order(at, overrides) {
  return Object.assign({ status: 'paid', createdAt: at, operator: 'cashier_a',
    operatorName: '店员甲', receivable: 180, originalAmount: 200,
    itemDiscount: 10, orderDiscount: 0, roundOff: 10, itemCount: 2,
    costTotal: 60, payMethod: 'wechat', items: [
      { goodsId: 'g1', name: '旧名', categoryId: 'c1', categoryName: '旧分类',
        qty: 1, lineOriginal: 100, linePaid: 100, lineCost: 30 },
      { goodsId: 'g2', name: '赠品', categoryId: 'c2', categoryName: '赠品',
        qty: 1, lineOriginal: 100, linePaid: 90, lineCost: 30 }
    ] }, overrides || {})
}

function run() {
  const firstAt = engine.dayStart('2026-11-01') + 1000
  const secondAt = engine.dayStart('2026-11-02') + 1000
  assert.strictEqual(engine.dayKey(firstAt), '2026-11-01')
  const first = engine.emptyDay('2026-11-01')
  const second = engine.emptyDay('2026-11-02')
  engine.addOrder(first, order(firstAt))
  engine.addPayment(first, { amount: 180, cashier: 'cashier_a' })
  engine.addPayment(second, { amount: -20, cashier: 'cashier_a' })
  engine.addMovement(first, { action: 'sale', operator: 'cashier_a',
    events: [{ type: 'sale', goodsId: 'g1', name: '旧名',
      categoryId: 'c1', categoryName: '旧分类', qtyDelta: -2, valueDelta: -60 }] })
  const merged = engine.mergeDays([first, second])
  assert.strictEqual(merged.store.turnover, 180)
  assert.strictEqual(merged.store.receipts, 160)
  assert.strictEqual(merged.store.orderCount, 1)
  assert.strictEqual(merged.cashiers.cashier_a.name, '店员甲')
  assert.strictEqual(Object.values(merged.store.goods).reduce((v, row) => v + row.amount, 0), 180)
  assert.strictEqual(Object.values(merged.store.categories).reduce((v, row) => v + row.amount, 0), 180)
  assert.strictEqual(Object.values(merged.store.movements)[0].qty, -2)
  assert.strictEqual(Object.values(merged.store.movements)[0].categoryName, '旧分类')

  const voided = order(firstAt, { status: 'void', voidedAt: secondAt })
  engine.addOrder(first, voided)
  engine.addVoid(second, voided)
  assert.strictEqual(first.store.turnover, 180, '撤单不能再计一次成交')
  assert.strictEqual(second.store.voidCount, 1)
  assert.strictEqual(second.store.receipts, -20, '撤单不等于退款')

  const legacy = engine.emptyDay('2026-11-01')
  engine.addOrder(legacy, order(firstAt, { receivable: 170, orderDiscount: 10 }))
  assert.strictEqual(Object.values(legacy.store.goods).reduce((v, row) => v + row.amount, 0), 170,
    '历史逐行金额与订单应收不一致时，商品汇总仍须与账本一致')
  assert.strictEqual(Object.values(legacy.store.categories).reduce((v, row) => v + row.amount, 0), 170)
  assert.strictEqual(Object.values(legacy.store.goods).reduce((v, row) => v + row.discount, 0),
    legacy.store.discount)
  assert.strictEqual(Object.values(legacy.store.goods).reduce((v, row) => v + row.cost, 0),
    legacy.store.cost)
  const zeroLines = engine.emptyDay('2026-11-01')
  engine.addOrder(zeroLines, order(firstAt, { receivable: 3,
    items: [{ goodsId: 'g1', linePaid: 0 }, { goodsId: 'g2', linePaid: 0 }] }))
  assert.strictEqual(Object.values(zeroLines.store.goods).reduce((v, row) => v + row.amount, 0), 3)
  const emptyLines = engine.emptyDay('2026-11-01')
  engine.addOrder(emptyLines, order(firstAt, { receivable: 3, items: [] }))
  assert.strictEqual(Object.values(emptyLines.store.goods)[0].name, '未分摊调整')
  assert.strictEqual(Object.values(emptyLines.store.goods)[0].amount, 3)

  const missing = engine.emptyDay('2026-11-01')
  engine.addOrder(missing, order(firstAt, { costTotal: null,
    items: [{ goodsId: '__proto__', name: '安全', qty: 1, linePaid: 180,
      lineOriginal: 200, lineCost: null }] }))
  assert.strictEqual(missing.store.missingCost, 1)
  assert.strictEqual({}.amount, undefined)
}

module.exports = { run }
