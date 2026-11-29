const assert = require('assert')
const Module = require('module')

function fakeCloud() {
  const records = Object.create(null)
  let openid = 'owner'
  const command = {
    gt: (value) => ({ op: 'gt', value }),
    gte: (value) => ({ op: 'gte', value }),
    lt: (value) => ({ op: 'lt', value }),
    lte: (value) => ({ op: 'lte', value }),
    and: (...rules) => ({ op: 'and', rules }),
    or: (rules) => ({ op: 'or', rules })
  }
  function matches(value, rule) {
    if (rule && typeof rule === 'object' && rule.op) {
      if (rule.op === 'gt') return value > rule.value
      if (rule.op === 'gte') return value >= rule.value
      if (rule.op === 'lt') return value < rule.value
      if (rule.op === 'lte') return value <= rule.value
      if (rule.op === 'and') return rule.rules.every((part) => matches(value, part))
      if (rule.op === 'or') return rule.rules.some((part) => matches(value, part))
    }
    if (rule && typeof rule === 'object' && !Array.isArray(rule)) {
      return Object.keys(rule).every((field) => matches(value && value[field], rule[field]))
    }
    return value === rule
  }
  function collection(name) {
    return {
      doc(id) {
        return {
          async get() {
            const data = records[name] && records[name][id]
            if (!data) {
              const error = new Error('document.get:fail document with _id ' + id + ' does not exist')
              error.errMsg = error.message
              throw error
            }
            return { data: Object.assign({ _id: id }, data) }
          }
        }
      },
      where(condition) {
        const sorts = []
        let max = Infinity
        const query = {
          orderBy(field, direction) { sorts.push({ field, direction }); return query },
          limit(value) { max = value; return query },
          async get() {
            const data = Object.entries(records[name] || {})
              .map(([id, value]) => Object.assign({ _id: id }, value))
              .filter((item) => matches(item, condition))
              .sort((left, right) => {
                for (const sort of sorts) {
                  const result = left[sort.field] < right[sort.field] ? -1 :
                    left[sort.field] > right[sort.field] ? 1 : 0
                  if (result) return sort.direction === 'desc' ? -result : result
                }
                return 0
              })
            return { data: data.slice(0, max) }
          }
        }
        return query
      }
    }
  }
  return {
    DYNAMIC_CURRENT_ENV: 'test',
    init() {},
    database() { return { command, collection } },
    getWXContext() { return { OPENID: openid } },
    setOpenid(value) { openid = value },
    seed(name, id, data) {
      if (!records[name]) records[name] = Object.create(null)
      records[name][id] = data
    }
  }
}

async function run() {
  const cloud = fakeCloud()
  const sourcePath = require.resolve('../cloudfunctions/sync/index')
  const originalLoad = Module._load
  let sync
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'wx-server-sdk') return cloud
      return originalLoad.call(this, request, parent, isMain)
    }
    delete require.cache[sourcePath]
    sync = require(sourcePath)
  } finally {
    Module._load = originalLoad
    delete require.cache[sourcePath]
  }
  const shopId = 'shop_cursor'
  const at = Date.now() - 10000
  cloud.seed('app_config', 'client_version', { minClientVersion: '0.9.5' })
  cloud.seed('shops', shopId, { name: '测试摊位', businessEpoch: 0 })
  cloud.seed('members', 'owner', { shopId, role: 'owner', nick: '店长' })
  cloud.seed('members', 'staff', { shopId, role: 'staff', nick: '店员' })
  cloud.seed('stock_snap', 'stock_secret', {
    shopId, goodsId: 'goods_1', qty: 1, value: 40, costKnown: true,
    reservations: { secret: { holdToken: 'SECRET_TOKEN', displayPermit: 'SECRET_PERMIT' } }
  })
  for (let index = 0; index < 1005; index++) {
    const id = 'product_' + String(index).padStart(3, '0')
    cloud.seed('products', id, { shopId, resourceId: id, name: id, version: 1 })
    cloud.seed('stock_snap', 'stock_' + id, { shopId, goodsId: id, qty: 1, value: 10 })
    cloud.seed('categories', 'category_' + String(index).padStart(3, '0'), {
      shopId, resourceId: 'category_' + index, name: '分类' + index
    })
  }
  for (let index = 0; index < 205; index++) {
    cloud.seed('orders', 'order_' + String(index).padStart(3, '0'), {
      shopId, operator: index % 2 ? 'staff' : 'owner', status: 'paid', updatedAt: at,
      items: [{ goodsId: 'goods_1', qty: 1 }]
    })
  }
  cloud.seed('orders', 'order_pending', {
    shopId, operator: 'owner', status: 'pending_payment', updatedAt: at,
    holdToken: 'SECRET_TOKEN'
  })
  for (let index = 0; index < 502; index++) {
    cloud.seed('stock_outbox', 'movement_' + String(index).padStart(3, '0'), {
      shopId, action: 'sale', operator: 'owner', businessId: 'order_' + index,
      createdAt: at, events: [{ goodsId: 'goods_1', qtyDelta: -1 }]
    })
  }
  cloud.seed('stock_outbox', 'z_restock', {
    shopId, action: 'restock', operator: 'owner', operatorName: '店长',
    businessId: 'internal_operation', createdAt: at,
    events: [{ goodsId: 'goods_1', qtyDelta: 1 }], requestHash: 'SECRET_HASH'
  })

  async function invoke(user, event) {
    cloud.setOpenid(user)
    const response = await sync.main(Object.assign({
      action: 'pull', clientVersion: '0.9.5', businessEpoch: 0, syncCursorVersion: 3
    }, event))
    assert.strictEqual(response.ok, true, response.message || response.error)
    return response.data
  }
  async function readCycle(user, since) {
    const result = { orders: [], movements: [], products: [], snaps: [], categories: [], pages: 0 }
    let cursor = { since }
    while (true) {
      const page = await invoke(user, cursor)
      result.pages++
      assert(result.pages < 10, '分页必须前进，不能无限重复同一毫秒')
      result.orders.push(...page.orders)
      result.movements.push(...page.movements)
      result.products.push(...page.products)
      result.snaps.push(...page.snaps)
      result.categories.push(...page.categories)
      page.snaps.forEach((snap) => {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(snap, 'reservations'), false)
      })
      if (page.orderDone && page.movementDone &&
          Object.values(page.resourceDone).every(Boolean)) {
        result.through = page.through
        return result
      }
      cursor = {
        since, through: page.through,
        orderCursor: page.orderCursor,
        movementCursor: page.movementCursor,
        orderDone: page.orderDone,
        movementDone: page.movementDone,
        resourceCursors: page.resourceCursors,
        resourceDone: page.resourceDone
      }
    }
  }
  const owner = await readCycle('owner', at - 1)
  assert.strictEqual(owner.orders.length, 205, '同毫秒的订单必须全部翻完')
  assert.strictEqual(new Set(owner.orders.map((item) => item._id)).size, 205)
  assert.strictEqual(owner.movements.length, 503, '同毫秒的流水必须全部翻完')
  assert.strictEqual(owner.products.length, 1005, '商品超过旧版 1000 条限制后必须全部拉取')
  assert.strictEqual(owner.snaps.length, 1006, '库存快照超过旧版 1000 条限制后必须全部拉取')
  assert.strictEqual(owner.categories.length, 1005, '分类超过旧版 200 条限制后必须全部拉取')
  assert.strictEqual(new Set(owner.movements.map((item) => item._id)).size, 503)
  assert(owner.pages >= 2)
  assert.strictEqual(owner.movements.find((item) => item._id === 'z_restock').requestHash, undefined)

  const staff = await readCycle('staff', at - 1)
  assert.strictEqual(staff.orders.length, 102, '店员只取得本人订单')
  assert.strictEqual(staff.movements.length, 1, '店员不能取得其他人的销售流水')
  assert.strictEqual(staff.movements[0]._id, 'z_restock', '过滤掉的记录也必须推进分页游标')
  assert.strictEqual(staff.movements[0].businessId, '')
  assert.strictEqual(staff.movements[0].operator, '')
  assert.strictEqual(staff.movements[0].operatorName, '')

  // 模拟事务先写时间戳、首次拉取结束后才提交；下一轮重叠读取必须拾回。
  cloud.seed('orders', 'late_commit', {
    shopId, operator: 'owner', status: 'paid', updatedAt: owner.through - 5000
  })
  const next = await readCycle('owner', owner.through - 60000)
  assert(next.orders.some((item) => item._id === 'late_commit'))

  for (let index = 0; index < 60; index++) {
    const id = 'hist_' + String(index).padStart(3, '0')
    cloud.seed('orders', shopId + '__' + id, {
      shopId, clientOrderId: id, operator: index % 2 ? 'staff' : 'owner',
      status: 'paid', createdAt: at, updatedAt: at, payMethod: 'cash'
    })
  }
  const firstHistory = await invoke('owner', { action: 'orderHistory', from: at - 1, to: at + 1 })
  assert.strictEqual(firstHistory.orders.length, 50)
  assert.strictEqual(firstHistory.hasMore, true)
  const secondHistory = await invoke('owner', {
    action: 'orderHistory', from: at - 1, to: at + 1, cursor: firstHistory.cursor
  })
  assert.strictEqual(secondHistory.orders.length, 10)
  assert.strictEqual(new Set(firstHistory.orders.concat(secondHistory.orders)
    .map((item) => item.clientOrderId)).size, 60)
  const staffHistory = await invoke('staff', { action: 'orderHistory', from: at - 1, to: at + 1 })
  assert.strictEqual(staffHistory.orders.length, 30)
  const ownDetail = await invoke('staff', { action: 'orderDetail', orderId: 'hist_001' })
  assert.strictEqual(ownDetail.clientOrderId, 'hist_001')
  cloud.setOpenid('staff')
  const deniedDetail = await sync.main({
    action: 'orderDetail', orderId: 'hist_000', clientVersion: '0.9.5', businessEpoch: 0
  })
  assert.strictEqual(deniedDetail.error, 'FORBIDDEN')
  const firstMovements = await invoke('owner', { action: 'movementHistory' })
  assert.strictEqual(firstMovements.movements.length, 50)
  assert.strictEqual(firstMovements.hasMore, true)
}

module.exports = { run }
