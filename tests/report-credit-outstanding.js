const assert = require('assert')
const Module = require('module')

async function run() {
  const sourcePath = require.resolve('../cloudfunctions/report/index')
  let openid = 'staff'
  const members = {
    staff: { shopId: 'shop_1', role: 'staff', nick: '店员' },
    owner: { shopId: 'shop_1', role: 'owner', nick: '店长' }
  }
  const orders = Array.from({ length: 1205 }, (_, index) => ({
    shopId: 'shop_1', operator: 'staff', status: 'paid',
    payMethod: 'credit', settled: false, receivable: 100 + index
  }))
  orders.push(
    { shopId: 'shop_1', operator: 'owner', status: 'paid', payMethod: 'credit', settled: false, receivable: 300 },
    { shopId: 'shop_1', operator: 'owner', status: 'paid', payMethod: 'credit', settled: false, receivable: 500 },
    { shopId: 'shop_1', operator: 'staff', status: 'paid', payMethod: 'credit', settled: true, receivable: 9999 },
    { shopId: 'shop_1', operator: 'staff', status: 'void', payMethod: 'credit', settled: false, receivable: 9999 }
  )
  const command = {
    neq: (value) => ({ neq: value }),
    aggregate: { sum: (value) => value, ifNull: (value) => value }
  }
  const db = {
    command,
    collection(name) {
      return {
        doc(id) {
          return { async get() {
            if (name === 'app_config') return { data: { minClientVersion: '0.9.5' } }
            if (name === 'members' && members[id]) return { data: members[id] }
            throw new Error('document.get:fail document with _id ' + id + ' does not exist')
          } }
        },
        where() {
          return { limit() { return { async get() {
            return { data: Object.entries(members).map(([id, value]) => ({ _id: id, ...value })) }
          } } } }
        },
        aggregate() {
          let condition
          return {
            match(value) { condition = value; return this },
            group() { return this },
            async end() {
              const selected = orders.filter((order) =>
                order.shopId === condition.shopId && order.operator === condition.operator &&
                order.status === condition.status && order.payMethod === condition.payMethod &&
                order.settled !== condition.settled.neq)
              return { list: selected.length ? [{
                amount: selected.reduce((sum, order) => sum + order.receivable, 0),
                count: selected.length
              }] : [] }
            }
          }
        }
      }
    }
  }
  const cloud = {
    DYNAMIC_CURRENT_ENV: 'test', init() {}, database: () => db,
    getWXContext: () => ({ OPENID: openid })
  }
  const originalLoad = Module._load
  let report
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'wx-server-sdk') return cloud
      return originalLoad.call(this, request, parent, isMain)
    }
    delete require.cache[sourcePath]
    report = require(sourcePath)
  } finally {
    Module._load = originalLoad
    delete require.cache[sourcePath]
  }
  const staff = await report.main({ action: 'creditOutstanding', clientVersion: '0.9.5' })
  assert.strictEqual(staff.ok, true, staff.message)
  assert.strictEqual(staff.data.count, 1205)
  assert.strictEqual(staff.data.amount, orders.slice(0, 1205)
    .reduce((sum, order) => sum + order.receivable, 0))
  assert.strictEqual(staff.data.complete, true)
  openid = 'owner'
  const owner = await report.main({ action: 'creditOutstanding', clientVersion: '0.9.5' })
  assert.strictEqual(owner.ok, true, owner.message)
  assert.deepStrictEqual(owner.data, { amount: 800, count: 2, complete: true })
}

module.exports = { run }
