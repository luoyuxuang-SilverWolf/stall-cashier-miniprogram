const assert = require('assert')
const dailyStore = require('../cloudfunctions/report/daily-store')
const engine = require('../cloudfunctions/report/daily-engine')

async function run() {
  const shopId = 'shop_test'
  const day = '2026-11-01'
  const at = engine.dayStart(day) + 1000
  const records = {
    shops: [{ _id: shopId, businessEpoch: 0 }],
    orders: [{ _id: shopId + '__o1', shopId, status: 'paid', createdAt: at,
      operator: 'owner', receivable: 100, originalAmount: 100,
      itemCount: 1, costTotal: 30, items: [
        { goodsId: 'g1', name: '商品', qty: 1, lineOriginal: 100,
          linePaid: 100, lineCost: 30 }
      ] }],
    payment_events: [], stock_outbox: [{ _id: 'movement1', shopId, createdAt: at,
      operator: 'staff1', events: [{ type: 'sale', goodsId: 'g1', name: '商品',
        qtyDelta: -1, valueDelta: -30 }] }], report_changes: [],
    report_backfill: [], report_days: [], members: []
  }
  function ref(collection, id) {
    return {
      async get() {
        const value = records[collection].find((row) => row._id === id)
        if (!value) throw new Error('document with _id ' + id + ' does not exist')
        if (collection === 'report_backfill' && value.unreadable) {
          throw new Error('collection.get:fail Unexpected token g in JSON at position 783')
        }
        return { data: value }
      },
      async set({ data }) {
        const list = records[collection]
        const index = list.findIndex((row) => row._id === id)
        if (index >= 0) list.splice(index, 1)
        list.push(Object.assign({ _id: id }, data))
      },
      async remove() {
        records[collection] = records[collection].filter((row) => row._id !== id)
      }
    }
  }
  function collection(name) {
    return {
      doc(id) { return ref(name, id) },
      where(query) {
        const list = records[name].filter((row) => row.shopId === query.shopId &&
          (typeof query.day !== 'string' || row.day === query.day))
        return {
          async count() { return { total: list.length } },
          orderBy() { return this },
          limit(size) { return { async get() {
            if (name === 'report_days' && list.some((row) => row.unreadable)) {
              throw new Error('collection.get:fail Unexpected token g in JSON at position 783')
            }
            return { data: list.slice(0, size) }
          } } },
          async get() { return { data: list } }
        }
      },
      aggregate() {
        return {
          match() { return this },
          group() { return this },
          async end() {
            const byDay = Object.create(null)
            records[name].forEach((row) => { byDay[row.day] = (byDay[row.day] || 0) + 1 })
            return { list: Object.keys(byDay).map((key) => ({ _id: key, count: byDay[key] })) }
          }
        }
      }
    }
  }
  const db = { command: { aggregate: { sum: () => 1 } }, collection,
    async runTransaction(work) { return work({ collection }) } }
  const _ = { and: (...args) => args, gte: (v) => v, lte: (v) => v,
    lt: (v) => v, gt: (v) => v, or: (v) => v }
  const store = dailyStore.create(db, _)
  const member = { role: 'owner', shopId }
  const result = await store.backfillDay(member, day)
  assert.strictEqual(result.done, true)
  assert.strictEqual(typeof records.report_days[0].dataJson, 'string')
  assert.strictEqual(records.report_days[0].data, undefined)
  assert.strictEqual(JSON.parse(records.report_days[0].dataJson).store.turnover, 100)
  let range = await store.range(member, 'owner', engine.dayStart(day), engine.dayStart(day) + engine.DAY,
    { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(range.complete, true)
  assert.strictEqual(range.store.turnover, 100)
  assert.strictEqual(range.store.movements.length, 1)
  assert.strictEqual(range.store.movements[0].amount, -30)
  const staff = { role: 'staff', shopId }
  const allowed = await store.range(staff, 'staff1',
    engine.dayStart(day), engine.dayStart(day) + engine.DAY,
    { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(allowed.my.movements.length, 1)
  const restricted = await store.range({ role: 'staff', shopId,
    permissions: { viewMovements: false } }, 'staff1',
  engine.dayStart(day), engine.dayStart(day) + engine.DAY,
  { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(restricted.complete, true)
  assert.deepStrictEqual(restricted.my.movements, [])

  // 模拟订单事务在回填最终检查后才提交；仅比较时间戳会漏掉它。
  records.report_changes.push({ _id: 'change1', shopId, day, changedAt: result.builtAt - 1 })
  range = await store.range(member, 'owner', engine.dayStart(day), engine.dayStart(day) + engine.DAY,
    { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(range.complete, false)
  assert.deepStrictEqual(range.missingDays, [day])
  assert.strictEqual((await store.backfillDay(member, day)).done, true)
  range = await store.range(member, 'owner', engine.dayStart(day), engine.dayStart(day) + engine.DAY,
    { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(range.complete, true)
  // 旧版含动态对象键的日报可能被云数据库 SDK 写入却无法解析读取。
  // 只重建派生缓存，不能改动原始订单。
  records.report_days[0].unreadable = true
  range = await store.range(member, 'owner', engine.dayStart(day), engine.dayStart(day) + engine.DAY,
    { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(range.complete, false)
  assert.deepStrictEqual(range.missingDays, [day])
  assert.strictEqual((await store.backfillDay(member, day)).done, true)
  range = await store.range(member, 'owner', engine.dayStart(day), engine.dayStart(day) + engine.DAY,
    { receiptsFrom: at, inventoryFrom: at }, false)
  assert.strictEqual(range.store.turnover, 100)

  records.report_backfill.push({ _id: shopId + '__report__0__' + day, unreadable: true })
  assert.strictEqual((await store.backfillDay(member, day)).done, true)
  assert.strictEqual(records.report_backfill.length, 0)
  assert.strictEqual(records.report_days[0].data, undefined)

  assert.strictEqual((await store.backfillDay({ role: 'staff', shopId }, day)).done, true)
}

module.exports = { run }
