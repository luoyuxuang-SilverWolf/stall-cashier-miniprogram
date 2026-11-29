const assert = require('assert')
const csv = require('../cloudfunctions/report/export-csv')

function run() {
  assert.strictEqual(csv.safe('=1+2'), '"\'=1+2"')
  assert.strictEqual(csv.safe('  @sum(1)'), '"\'  @sum(1)"')
  assert.strictEqual(csv.safe('普通"商品'), '"普通""商品"')
  assert.strictEqual(csv.safe(-41), '-41', '负毛利与负库存变动应保留为可计算数字')
  assert.strictEqual(csv.safe('-41'), '"\'-41"', '文本仍须防止公式解释')
  const data = { from: 1793452800000, to: 1793539200000,
    generatedAt: Date.UTC(2026, 10, 1), receiptsComplete: false,
    inventoryComplete: true,
    store: { turnover: 100, receipts: null, orderCount: 1, itemCount: 1,
      discount: 0, cost: 40, profit: 60, missingCost: 0,
      voidCount: 0, voidAmount: 0,
      goods: [{ goodsId: 'g1', name: '=cmd|x', categoryName: '测试',
        qty: 1, amount: 100, discount: 0, cost: 40, missingCost: 0 }],
      movements: [] }, days: [] }
  const first = csv.build('products', data, null, 0, 1)
  const next = csv.build('products', data, null, first.nextOffset, 1)
  assert.ok(first.content.includes('历史可追溯'))
  assert.ok(next.content.includes("'=cmd|x"))
  assert.strictEqual(next.nextOffset, null)
  assert.strictEqual(csv.build('overview', data).nextOffset, null)
  assert.strictEqual(csv.sectionRows('inventory', data,
    { totals: { onHand: 5, available: 3, reserved: 2 } })[1][2], 5)
  const inventoryRows = csv.sectionRows('inventory', Object.assign({}, data, {
    store: Object.assign({}, data.store, { movements: [{ type: 'sale',
      goodsId: 'g1', name: '=bad', categoryId: 'c1', categoryName: '旧分类',
      qty: -1, amount: -40, count: 1 }] })
  }), { totals: { onHand: 5 }, items: [{ id: 'g1', name: '=bad',
    onHand: 5, reserved: 1, available: 4, known: true, value: 200 }] })
  assert.ok(inventoryRows.some((row) => row[0] === '当前商品库存' && row[3] === 200))
  assert.ok(inventoryRows.some((row) => row[0] === '期间分类变动' && row[2] === -1))
  assert.ok(csv.build('inventory', data,
    { totals: { onHand: 5 }, items: [{ id: 'g1', name: '=bad',
      onHand: 5, reserved: 1, available: 4, known: true, value: 200 }] }
  ).content.includes("'=bad"))
  assert.throws(() => csv.sectionRows('other', data), (error) => error.code === 'BAD_SECTION')
}
module.exports = { run }
