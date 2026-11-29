const assert = require('assert')
const Module = require('module')

function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function fakeCloud() {
  const records = new Map()
  let openid = ''

  function key(collection, id) {
    return collection + '/' + id
  }

  function missing(id) {
    const error = new Error('document.get:fail document with _id ' + id + ' does not exist')
    error.errMsg = error.message
    return error
  }

  function reference(collection, id, transaction) {
    const documentKey = key(collection, id)
    return {
      async get() {
        const record = records.get(documentKey)
        if (transaction && !transaction.reads.has(documentKey)) {
          transaction.reads.set(documentKey, record ? record.version : 0)
        }
        const pending = transaction && transaction.writes.get(documentKey)
        const data = pending || (record && record.data)
        if (!data) throw missing(id)
        return { data: Object.assign({ _id: id }, copy(data)) }
      },
      async set({ data }) {
        if (transaction) transaction.writes.set(documentKey, copy(data))
        else records.set(documentKey, { version: (records.get(documentKey)?.version || 0) + 1, data: copy(data) })
      },
      async update({ data }) {
        const previous = transaction && transaction.writes.get(documentKey)
        const record = records.get(documentKey)
        if (!previous && !record) throw missing(id)
        const updated = Object.assign({}, copy(previous || record.data), copy(data))
        if (transaction) transaction.writes.set(documentKey, updated)
        else records.set(documentKey, { version: record.version + 1, data: updated })
      },
      async remove() {
        if (transaction) transaction.writes.set(documentKey, null)
        else records.delete(documentKey)
      }
    }
  }

  function collection(name, transaction) {
    return {
      doc(id) { return reference(name, id, transaction) },
      where(condition) {
        return {
          limit(max) {
            return {
              async get() {
                const data = [...records.entries()]
                  .filter(([documentKey]) => documentKey.startsWith(name + '/'))
                  .map(([documentKey, record]) => Object.assign({
                    _id: documentKey.slice(name.length + 1)
                  }, copy(record.data)))
                  .filter((item) => Object.keys(condition).every((key) => item[key] === condition[key]))
                return { data: data.slice(0, max) }
              }
            }
          }
        }
      }
    }
  }

  const database = {
    command: {},
    collection(name) { return collection(name) },
    async runTransaction(work) {
      const transaction = { reads: new Map(), writes: new Map() }
      const result = await work({ collection(name) { return collection(name, transaction) } })
      for (const [documentKey, version] of transaction.reads) {
        if ((records.get(documentKey)?.version || 0) !== version) {
          const error = new Error('DATABASE_TRANSACTION_CONFLICT')
          error.errCode = -501001
          throw error
        }
      }
      for (const [documentKey, data] of transaction.writes) {
        if (data === null) records.delete(documentKey)
        else records.set(documentKey, {
          version: (records.get(documentKey)?.version || 0) + 1,
          data
        })
      }
      return result
    }
  }
  return {
    DYNAMIC_CURRENT_ENV: 'test',
    init() {},
    database() { return database },
    getWXContext() { return { OPENID: openid } },
    setOpenid(value) { openid = value },
    seed(collectionName, id, data) { records.set(key(collectionName, id), { version: 1, data: copy(data) }) },
    read(collectionName, id) { return copy(records.get(key(collectionName, id))?.data) },
    list(collectionName) {
      return [...records.entries()]
        .filter(([documentKey]) => documentKey.startsWith(collectionName + '/'))
        .map(([, record]) => copy(record.data))
    }
  }
}

async function run() {
  const cloud = fakeCloud()
  const checkoutPath = require.resolve('../cloudfunctions/checkout/index')
  const originalLoad = Module._load
  let checkout
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'wx-server-sdk') return cloud
      return originalLoad.call(this, request, parent, isMain)
    }
    delete require.cache[checkoutPath]
    checkout = require(checkoutPath)
  } finally {
    Module._load = originalLoad
  }

  const shopId = 'shop_race'
  const goodsId = 'goods_last'
  cloud.seed('shops', shopId, { businessEpoch: 0, businessResetting: false })
  cloud.seed('products', shopId + '__' + goodsId, {
    shopId, name: '最后一件', unit: '件', price: 100, stockEnabled: true,
    onShelf: true, hasCost: true, cost: 40
  })
  cloud.seed('stock_snap', shopId + '__' + goodsId, {
    shopId, goodsId, qty: 1, value: 40, costKnown: true, reservations: {}
  })

  const users = Array.from({ length: 6 }, (_, index) => 'cashier_' + index)
  users.forEach((user, index) => cloud.seed('members', user, {
    shopId, role: 'staff', nick: '收银员' + index, createdAt: index
  }))

  function invoke(user, event) {
    cloud.setOpenid(user)
    return checkout.main(Object.assign({ clientVersion: '0.9.5', businessEpoch: 0 }, event))
  }
  function reserve(orderId, attemptId) {
    return {
      action: 'reserve', clientOrderId: orderId, attemptId,
      reservationProtocolVersion: 3, payMethod: 'wechat',
      items: [{ goodsId, qty: 1, price: 100, discountType: 'none', discountValue: 0 }]
    }
  }

  const old = await invoke(users[0], Object.assign({}, reserve('old_1', 'old_a'), {
    reservationProtocolVersion: 2
  }))
  assert.strictEqual(old.error, 'PROTOCOL_UNSUPPORTED', '旧亮码协议不可再次锁库存')

  const results = await Promise.all(users.map((user, index) =>
    invoke(user, reserve('order_' + index, 'attempt_' + index))
  ))
  const winners = results.map((result, index) => ({ result, index })).filter((item) => item.result.ok)
  assert.strictEqual(winners.length, 1, '六人争抢最后一件商品只能成功锁定一次')
  assert.strictEqual(cloud.read('stock_snap', shopId + '__' + goodsId).qty, 1)
  assert.strictEqual(Object.keys(cloud.read('stock_snap', shopId + '__' + goodsId).reservations).length, 1)
  const winner = winners[0]
  const user = users[winner.index]
  const id = 'order_' + winner.index
  const attemptId = 'attempt_' + winner.index
  const held = winner.result.data

  const activation = await invoke(user, {
    action: 'activateHold', clientOrderId: id, attemptId,
    reservationProtocolVersion: 3, requestHash: held.requestHash, holdToken: held.holdToken
  })
  assert.strictEqual(activation.ok, true, '获胜方才能取得亮码许可')
  const missingAttemptStatus = await invoke(user, {
    action: 'holdStatus', clientOrderId: id, reservationProtocolVersion: 3
  })
  assert.strictEqual(missingAttemptStatus.error, 'IDEMPOTENCY_CONFLICT', '查单不可省略亮码尝试号')
  const badFinalize = await invoke(user, {
    action: 'finalize', clientOrderId: id, attemptId,
    reservationProtocolVersion: 3, requestHash: held.requestHash, holdToken: held.holdToken
  })
  assert.strictEqual(badFinalize.error, 'HOLD_CONFLICT', '缺少亮码许可不能落单')
  assert.strictEqual(cloud.read('stock_snap', shopId + '__' + goodsId).qty, 1)

  const cancelled = await invoke(user, {
    action: 'cancelHold', clientOrderId: id, attemptId, reservationProtocolVersion: 3
  })
  assert.strictEqual(cancelled.ok, true)
  assert.strictEqual(cloud.read('orders', shopId + '__' + id).status, 'hold_cancelled')
  assert.strictEqual(Object.keys(cloud.read('stock_snap', shopId + '__' + goodsId).reservations).length, 0)
  const lateRetry = await invoke(user, reserve(id, attemptId))
  assert.strictEqual(lateRetry.ok, false, '取消后迟到的同订单重试不可重新锁库存')

  const next = await invoke(users[1], reserve('next_1', 'next_a'))
  assert.strictEqual(next.ok, true, '取消后新订单可以锁定释放的库存')
  const permit = await invoke(users[1], {
    action: 'activateHold', clientOrderId: 'next_1', attemptId: 'next_a',
    reservationProtocolVersion: 3, requestHash: next.data.requestHash,
    holdToken: next.data.holdToken
  })
  assert.strictEqual(permit.ok, true)
  const paid = await invoke(users[1], {
    action: 'finalize', clientOrderId: 'next_1', attemptId: 'next_a',
    reservationProtocolVersion: 3, requestHash: next.data.requestHash,
    holdToken: next.data.holdToken, displayPermit: permit.data.displayPermit
  })
  assert.strictEqual(paid.ok, true)
  assert.strictEqual(cloud.read('orders', shopId + '__next_1').status, 'paid')
  assert.strictEqual(cloud.read('stock_snap', shopId + '__' + goodsId).qty, 0)
  assert.strictEqual(cloud.list('stock_outbox').length, 1, '成交只产生一笔扣库存流水')
  const duplicate = await invoke(users[1], {
    action: 'finalize', clientOrderId: 'next_1', attemptId: 'next_a',
    reservationProtocolVersion: 3, requestHash: next.data.requestHash,
    holdToken: next.data.holdToken, displayPermit: permit.data.displayPermit
  })
  assert.strictEqual(duplicate.ok, true)
  assert.strictEqual(cloud.list('stock_outbox').length, 1, '落单重试不可重复扣库存')
  const wrongDuplicate = await invoke(users[1], {
    action: 'finalize', clientOrderId: 'next_1', attemptId: 'wrong_attempt',
    reservationProtocolVersion: 3, requestHash: next.data.requestHash,
    holdToken: next.data.holdToken, displayPermit: permit.data.displayPermit
  })
  assert.strictEqual(wrongDuplicate.error, 'IDEMPOTENCY_CONFLICT', '已成交订单重试仍须校验尝试号')
  const cancelBeforeReserve = await invoke(users[2], {
    action: 'cancelHold', clientOrderId: 'late_1', attemptId: 'late_a',
    reservationProtocolVersion: 3
  })
  assert.strictEqual(cancelBeforeReserve.ok, true)
  assert.strictEqual(cloud.read('orders', shopId + '__late_1').status, 'hold_cancelled')
  const lateReserve = await invoke(users[2], reserve('late_1', 'late_a'))
  assert.strictEqual(lateReserve.ok, false, '取消先于 reserve 到达也必须阻止迟到锁库存')
}

module.exports = { run }
