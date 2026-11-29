const assert = require('assert')
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
let assertions = 0

function equal(actual, expected, message) {
  assertions++
  assert.strictEqual(actual, expected, message)
}

function ok(value, message) {
  assertions++
  assert.ok(value, message)
}

function throws(fn, code, message) {
  assertions++
  assert.throws(fn, (error) => !code || error.code === code, message)
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function testBuiltInSuite() {
  const result = require('../core/selftest').run()
  equal(result.failures.length, 0, result.failures.join('\n'))
  equal(result.passed, 12, '内置算例数量变化')
}

function testCalculationContract() {
  const client = require('../core/calc')
  const server = require('../cloudfunctions/checkout/calc')
  const clientDiagnostic = require('../core/diagnostic-contract')
  const serverDiagnostic = require('../cloudfunctions/checkout/diagnostic-contract')
  const fields = [
    'itemCount',
    'originalAmount',
    'itemDiscount',
    'subtotal',
    'orderDiscount',
    'due',
    'roundOff',
    'receivable',
    'checksum',
    'ok'
  ]
  const lineFields = [
    'qty',
    'price',
    'original',
    'subtotal',
    'discount',
    'discountType',
    'discountValue',
    'lineDiscount',
    'paid'
  ]
  const discounts = ['none', 'percent', 'fixed_price', 'deduct']
  const orderDiscounts = ['none', 'percent', 'deduct', 'manual']
  const roundRules = ['none', 'round_jiao', 'floor_jiao', 'round_yuan', 'floor_yuan', 'ceil_yuan']
  let seed = 20261031
  function random(max) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed % max
  }

  for (let caseIndex = 0; caseIndex < 3000; caseIndex++) {
    const items = []
    const count = 1 + random(8)
    for (let index = 0; index < count; index++) {
      const discountType = discounts[random(discounts.length)]
      items.push({
        goodsId: 'g_' + index,
        price: random(999999),
        qty: 1 + random(20),
        cost: null,
        discountType,
        discountValue:
          discountType === 'percent'
            ? 1 + random(100)
            : discountType === 'none'
            ? 0
            : random(999999)
      })
    }
    const input = {
      items,
      orderDiscountType: orderDiscounts[random(orderDiscounts.length)],
      orderDiscountValue: random(3000000),
      roundOffRule: roundRules[random(roundRules.length)]
    }
    const left = client.calcOrder(input)
    const right = server.calcOrder(input)
    fields.forEach((field) => equal(right[field], left[field], '计算契约字段不一致: ' + field))
    equal(right.items.length, left.items.length, '订单行数不一致')
    right.items.forEach((line, index) => {
      lineFields.forEach((field) =>
        equal(line[field], left.items[index][field], '订单行字段不一致: ' + field)
      )
    })
  }

  equal(
    JSON.stringify(clientDiagnostic.input()),
    JSON.stringify(serverDiagnostic.input()),
    '小程序自检的客户端/云端固定算例不一致'
  )
  equal(
    JSON.stringify(clientDiagnostic.summarize(client.calcOrder(clientDiagnostic.input()))),
    JSON.stringify(serverDiagnostic.summarize(server.calcOrder(serverDiagnostic.input()))),
    '小程序自检的客户端/云端固定算例结果不一致'
  )
}

function testOrderEngine() {
  const engine = require('../cloudfunctions/checkout/order-engine')
  const lines = engine.normalizeIntentItems([
    { goodsId: 'g_a', qty: 2, price: 500, discountType: 'none', discountValue: 0 },
    { goodsId: 'g_a', qty: 3, price: 400, discountType: 'percent', discountValue: 80 }
  ])
  const groups = engine.groupByGoods(lines)
  equal(groups.length, 1, '同商品多行必须合并校验库存')
  equal(groups[0].qty, 5, '同商品合计数量错误')
  throws(
    () => engine.normalizeIntentItems([{ goodsId: '__proto__', qty: 1, price: 100 }]),
    'BAD_ITEM',
    '保留对象键不得作为商品编号影响库存分组'
  )
  throws(
    () =>
      engine.normalizeIntentItems([
        { goodsId: 'g_a', qty: 1.5, price: 500, discountType: 'none', discountValue: 0 }
      ]),
    'BAD_QTY',
    '服务端必须拒绝小数数量'
  )
  throws(
    () =>
      engine.normalizeIntentItems(
        new Array(31).fill(0).map((_, index) => ({
          goodsId: 'g_' + index,
          qty: 1,
          price: 100,
          discountType: 'none',
          discountValue: 0
        }))
      ),
    'TOO_MANY_GOODS',
    '服务端必须限制一单最多 30 种商品'
  )
  const gift = engine.normalizeOptions({
    payMethod: 'gift',
    orderDiscountType: 'none',
    orderDiscountValue: 0,
    roundOffRule: 'ceil_yuan'
  })
  equal(gift.orderDiscountType, 'manual', '赠送必须改为手动总价')
  equal(gift.orderDiscountValue, 0, '赠送总价必须为零')
  equal(gift.roundOffRule, 'none', '赠送不应再抹零')
  equal(engine.proportionalCost(1001, 3, 3), 1001, '售罄必须带走全部成本尾差')
  equal(engine.proportionalCost(1001, 3, 1), 334, '部分出库成本分摊错误')
  const activeHolds = engine.activeReservations(
    {
      reservations: {
        active: { qty: 7, value: 701, expiresAt: 200 },
        expired: { qty: 3, value: 300, expiresAt: 100 }
      }
    },
    150
  )
  equal(Object.keys(activeHolds).length, 1, '过期库存锁必须自动失效')
  equal(activeHolds.active.qty, 7, '有效库存锁数量错误')
  const holdTotals = engine.reservationTotals(activeHolds)
  equal(holdTotals.qty, 7, '库存锁合计数量错误')
  equal(holdTotals.value, 701, '库存锁合计成本错误')
  equal(
    engine.needsSaleOutbox({ items: [{ stockTracked: true, deductedQty: 1 }] }),
    true,
    '真实扣库存的成交订单必须要求存在 sale 流水'
  )
  equal(
    engine.needsSaleOutbox({ items: [{ stockTracked: false, deductedQty: 1 }] }),
    false,
    '未跟踪库存的成交订单不得误报缺少库存流水'
  )
  equal(
    engine.needsSaleOutbox({ items: [{ stockTracked: true, deductedQty: 0 }] }),
    false,
    '没有实际扣减数量的订单不得要求库存流水'
  )
  const sale = { items: [{ goodsId: 'g_a', stockTracked: true, deductedQty: 2 }] }
  equal(
    engine.saleOutboxMatchesOrder(sale, {
      action: 'sale', events: [{ goodsId: 'g_a', type: 'sale', qtyDelta: -2 }]
    }),
    true,
    '扣库存流水数量必须与订单一致'
  )
  equal(
    engine.saleOutboxMatchesOrder(sale, {
      action: 'sale', events: [{ goodsId: 'g_a', type: 'sale', qtyDelta: -1 }]
    }),
    false,
    '已存在但数量不一致的库存流水必须被发现'
  )
  throws(
    () => engine.verifyClientSummary({ receivable: 999 }, { receivable: 1000 }),
    'CLIENT_STALE',
    '客户端金额被篡改时必须拒绝'
  )
}

function testCashierStatistics() {
  const report = require('../cloudfunctions/report/report-engine')
  const local = require('../core/cashier-stats')
  const now = 2000000000000
  equal(report.aggregateRows({ list: [{ count: 3 }] })[0].count, 3, 'CloudBase 聚合结果必须读取 list')
  equal(report.aggregateRows({ data: [{ count: 2 }] })[0].count, 2, '聚合结果兼容 data 字段')
  equal(report.aggregateRows({}).length, 0, '异常聚合结果必须安全降级为空数组')
  const range = report.normalizeRange({ from: now - 7 * report.DAY, to: now }, now)
  equal(range.to - range.from, 7 * report.DAY, '云端报表时间范围错误')
  throws(
    () => report.normalizeRange({ from: now - 32 * report.DAY, to: now }, now),
    'BAD_RANGE',
    '云端报表必须限制最多 31 天'
  )

  const merged = report.mergeStats({
    shopId: 'shop_stats',
    currentOpenid: 'staff_b',
    members: [
      { openid: 'owner_a', nick: '店长A', role: 'owner' },
      { openid: 'staff_b', nick: '店员B', role: 'staff' },
      { openid: 'staff_zero', nick: '店员零单', role: 'staff' }
    ],
    paid: [
      {
        _id: 'owner_a',
        operatorName: '店长A',
        turnover: 1000,
        orderCount: 2,
        itemCount: 3,
        profit: 400,
        missingCost: 0
      },
      {
        _id: 'staff_b',
        operatorName: '店员B',
        turnover: 800,
        orderCount: 1,
        itemCount: 2,
        profit: 0,
        missingCost: 1
      },
      {
        _id: 'departed_c',
        operatorName: '已离店C',
        turnover: 500,
        orderCount: 1,
        itemCount: 1,
        profit: 200,
        missingCost: 0
      }
    ],
    unsettled: [
      { _id: 'staff_b', operatorName: '店员B', amount: 300, count: 1 }
    ],
    voided: [
      { _id: 'owner_a', operatorName: '店长A', amount: 600, count: 1 }
    ],
    receiptsComplete: true,
    receipts: [
      { _id: 'owner_a', amount: 1000 },
      { _id: 'staff_b', amount: 500 },
      { _id: 'departed_c', amount: 500 }
    ]
  })
  const staff = merged.rows.find((row) => row.name === '店员B')
  const departed = merged.rows.find((row) => row.name === '已离店C')
  const zero = merged.rows.find((row) => row.name === '店员零单')
  equal(staff.turnover, 800, '赊账必须计入收银员成交额')
  equal(staff.received, 500, '未结赊账不能计入实收额')
  equal(report.mergeStats({ shopId: 'shop_stats', paid: [{ _id: 'staff_b', turnover: 800 }] }).rows[0].received,
    null, '历史收款事件不全时不得用当前赊账状态推算实收')
  equal(staff.isMe, true, '云端排名必须标记当前成员')
  equal(staff.missingCost, 1, '缺成本订单必须标记毛利不完整')
  equal(departed.departed, true, '已离店成员必须保留历史排名标记')
  equal(zero.orderCount, 0, '当前零订单成员也应出现在排名中')
  equal(merged.totals.turnover, 2300, '全店成交额合计错误')
  equal(merged.rows.find((row) => row.name === '店长A').voidCount, 1, '撤单必须单独统计')
  ok(!merged.rows.some((row) => row.id === 'owner_a' || row.id === 'staff_b'), '接口不得返回 OpenID')

  const createdAt = { from: 10, to: 20 }
  const ownerMatch = report.salesBreakdownMatch(
    { shopId: 'shop_stats', role: 'owner' }, 'owner_a', createdAt
  )
  const staffMatch = report.salesBreakdownMatch(
    { shopId: 'shop_stats', role: 'staff' }, 'staff_b', createdAt
  )
  equal(ownerMatch.operator, undefined, '店长销售分类统计应覆盖全店订单')
  equal(staffMatch.operator, 'staff_b', '店员销售分类统计只能读取本人订单')
  equal(staffMatch.status, 'paid', '销售分类统计不能纳入撤单和待付款库存锁')
  equal(staffMatch.createdAt, createdAt, '销售分类统计必须使用所选时间范围')
  const breakdown = report.salesBreakdownRows(
    [
      { _id: 'wechat', amount: 300, count: 2 },
      { _id: 'gift', amount: 0, count: 1 },
      { _id: '__proto__', amount: 100, count: 1 }
    ],
    [
      { name: '钥匙串', qty: 6 },
      { name: '挂件', qty: 4 }
    ]
  )
  equal(breakdown.pays.find((row) => row.key === 'gift').count, 1, '赠送单应计入收款方式单数')
  equal(breakdown.pays.find((row) => row.key === 'gift').amount, 0, '赠送单不能虚增成交额')
  equal(breakdown.pays.find((row) => row.key === 'other').amount, 100, '未知收款方式应安全归入其他')
  equal(breakdown.tops[0].name, '钥匙串', '商品榜应按销售件数排序')
  ok(!JSON.stringify(breakdown).includes('staff_b'), '销售分类统计不得返回收银员身份')

  const fallback = local.aggregate(
    [
      {
        id: 'o1',
        status: 'paid',
        operator: 'staff_b',
        operatorName: '店员B',
        receivable: 800,
        itemCount: 2,
        profit: null,
        payMethod: 'credit',
        settled: false
      },
      {
        id: 'o2',
        status: 'void',
        operator: 'staff_b',
        operatorName: '店员B',
        receivable: 600,
        itemCount: 1,
        profit: 100,
        payMethod: 'cash'
      },
      {
        id: 'internal_hold',
        status: 'hold_expired',
        operator: 'ghost_operator',
        operatorName: '内部库存锁',
        receivable: 99999,
        itemCount: 99
      }
    ],
    { single: false }
  ).rows[0]
  equal(fallback.turnover, 800, '本地降级成交额错误')
  equal(fallback.received, 0, '本地降级未结赊账实收额错误')
  equal(fallback.voidCount, 1, '本地降级撤单统计错误')
  equal(
    local.aggregate(
      [
        { status: 'hold_expired', operator: 'ghost_operator', operatorName: '内部库存锁' }
      ],
      { single: false }
    ).rows.length,
    0,
    '过期库存锁内部状态不得生成零金额收银员排名'
  )
}

function testMemberNameContract() {
  const client = require('../core/member-name')
  const server = require('../cloudfunctions/shop/member-name')
  const samples = [
    ['小王A1', true],
    ['Alice2026', true],
    ['张三李四王五六七八九十甲', true],
    ['', false],
    ['小 王', false],
    ['小王_1', false],
    ['小王-', false],
    ['小王！', false],
    ['🙂', false],
    ['张三李四王五六七八九十甲乙', false]
  ]
  samples.forEach(([name, expected]) => {
    const left = client.validate(name)
    const right = server.validate(name)
    equal(left.ok, expected, '客户端称呼校验错误: ' + name)
    equal(right.ok, expected, '服务端称呼校验错误: ' + name)
    equal(left.message, right.message, '客户端与服务端称呼错误提示不一致: ' + name)
  })
  equal(client.validate('Alice1').normalized, 'alice1', '英文称呼必须忽略大小写判断重名')
}

function testClientVersionContract() {
  const clientVersion = require('../core/app-version')
  const serverGate = require('../cloudfunctions/checkout/version-gate')

  equal(clientVersion.VERSION, '0.9.5', '客户端版本必须升级为 0.9.5')
  equal(clientVersion.LABEL, '正式版v0.9.5', '展示版本必须统一')
  equal(clientVersion.compare('0.9.1', '0.9.1'), 0, '相同版本必须兼容')
  equal(clientVersion.compare('0.10.0', '0.9.1'), 1, '版本比较不能按字符串排序')
  equal(clientVersion.compare('0.9.0', '0.9.1'), -1, '低版本必须被识别')
  equal(clientVersion.compare('bad', '0.9.1'), null, '非法版本必须无法识别')
  equal(serverGate.DEFAULT_MIN_VERSION, '0.9.5', '云端安全默认最低版本必须为 0.9.5')
  equal(serverGate.compare('1.0.0', '0.9.1'), 1, '云端必须正确比较跨主版本')

  const clientCloud = fs.readFileSync(path.join(root, 'core/cloud.js'), 'utf8')
  ok(clientCloud.includes('payload.clientVersion = appVersion.VERSION'), '所有云函数请求必须自动携带客户端版本')

  ;['shop', 'sync', 'checkout', 'report'].forEach((name) => {
    const indexSource = fs.readFileSync(path.join(root, 'cloudfunctions', name, 'index.js'), 'utf8')
    const gateSource = fs.readFileSync(path.join(root, 'cloudfunctions', name, 'version-gate.js'), 'utf8')
    ok(indexSource.includes('versionGate.assertClientVersion'), name + ' 必须执行云端版本门禁')
    ok(gateSource.includes("collection('app_config')"), name + ' 必须读取统一最低版本配置')
    ok(gateSource.includes("error.code = 'CLIENT_VERSION_TOO_LOW'"), name + ' 必须返回统一低版本错误码')
  })

  const checkout = fs.readFileSync(path.join(root, 'cloudfunctions/checkout/index.js'), 'utf8')
  ok(checkout.includes("error: 'QR_RESERVATION_REQUIRED'"), '云端必须关闭二维码旧版直结入口')
  ok(checkout.includes("String(event.action || '') !== 'cancelHold'"), '低版本仍必须能够释放已有库存锁')
}

function testStoreInvariants() {
  const memory = {}
  global.wx = {
    getStorageSync(key) {
      return clone(memory[key])
    },
    setStorageSync(key, value) {
      memory[key] = clone(value)
    },
    removeStorageSync(key) {
      delete memory[key]
    },
    getStorageInfoSync() {
      return { keys: Object.keys(memory), currentSize: 0, limitSize: 10240 }
    }
  }

  const store = require('../core/store')
  store.init()
  store.resetAll()
  const goods = store.addGoods({
    name: '零成本测试品',
    price: 500,
    cost: 0,
    stock: 5,
    stockEnabled: true,
    lowStock: 1
  })
  equal(goods.hasCost, true, '0 元成本必须视为已知成本')
  equal(goods.stockValue, 0, '0 元成本库存值错误')
  store.updateGoods(goods.id, { cost: 200 })
  equal(goods.stockValue, 0, '修改最近进货价不能重估现有库存')
  ok(store.revalueStock(goods.id, 1001, '核对进货单'), '成本重估应成功')
  equal(goods.stockValue, 1001, '库存总成本重估错误')
  equal(store.restock(goods.id, 1.5, 200, ''), null, '入库必须拒绝小数数量')
  equal(store.countStock(goods.id, 2.5, ''), null, '盘点必须拒绝小数数量')
  const fullStock = store.addGoods({ name: '库存上限', price: 100, cost: 10, stock: 9999 })
  equal(store.restock(fullStock.id, 1, 10, ''), null, '入库后库存不能超过 9999')

  store.updateSettings({ mergeSame: false })
  const first = store.addToCart(goods.id)
  const second = store.addToCart(goods.id)
  ok(first.ok && second.ok, '测试商品应可加入购物车')
  equal(store.updateLine(first.line.key, { qty: 1.2 }), null, '购物车必须拒绝小数数量')
  equal(first.line.qty, 1, '非法数量不能污染原购物车行')
  ok(store.updateLine(first.line.key, { qty: 4 }), '整数数量应可更新')
  const created = store.createOrder({ payMethod: 'cash', paidAmount: 5000, roundOffRule: 'none' })
  ok(created.ok, created.message)
  equal(created.order.items.length, 2, '同商品多行必须保留价格行')
  equal(created.order.costTotal, 1001, '同商品多行成本总额必须只扣一次并完整分摊')
  equal(goods.stock, 0, '售罄后库存应为零')
  equal(goods.stockValue, 0, '售罄后不能残留库存成本')
  equal(store.voidOrder(created.order.id, ''), false, '撤单必须填写原因')
  equal(store.voidOrder(created.order.id, '顾客取消'), true, '有效撤单应成功')
  equal(goods.stock, 5, '撤单必须按订单快照恢复库存')
  equal(goods.stockValue, 1001, '撤单必须按订单快照恢复成本')

  store.resetAll()
  const unknownCost = store.addGoods({ name: '未知成本', price: 600, cost: null, stock: 2 })
  store.updateGoods(unknownCost.id, { cost: 200 })
  equal(
    unknownCost.inventoryCostKnown,
    false,
    '修改最近进货价不能把既有未知库存成本伪装成已知'
  )
  store.addToCart(unknownCost.id)
  const unknownOrder = store.createOrder({ payMethod: 'wechat', roundOffRule: 'none' })
  ok(unknownOrder.ok, '未知成本商品也应可销售')
  equal(unknownOrder.order.costTotal, null, '未知成本不能按 0 伪造毛利')
  equal(store.voidOrder(unknownOrder.order.id, '录入错误'), true, '未知毛利订单仍应可撤单')
  equal(unknownCost.stock, 2, '未知成本订单撤单也必须恢复数量')
  ok(store.revalueStock(unknownCost.id, 0, '确认历史库存为零成本'), '零差额重估也应能确认成本')
  equal(unknownCost.inventoryCostKnown, true, '显式重估后库存成本应变为已知')

  store.resetAll()
  const giftGoods = store.addGoods({ name: '赠品', price: 800, cost: 300, stock: 1 })
  const removable = store.addToCart(giftGoods.id)
  store.decLine(removable.line.key)
  equal(store.getState().cart.items.length, 0, '数量减到 0 时应移除购物车行')
  store.addToCart(giftGoods.id)
  const giftOrder = store.createOrder({
    payMethod: 'gift',
    orderDiscountType: 'none',
    orderDiscountValue: 0,
    roundOffRule: 'ceil_yuan'
  })
  ok(giftOrder.ok, '赠送订单应可创建')
  equal(giftOrder.order.receivable, 0, '赠送不能计入营业额')
  equal(giftOrder.order.paidAmount, 0, '赠送不能记录实收')
  const paymentSummary = store.summarize([
    giftOrder.order,
    Object.assign({}, giftOrder.order, {
      id: 'paid-order',
      payMethod: 'wechat',
      receivable: 100,
      paidAmount: 100
    })
  ])
  equal(paymentSummary.payMap.gift, 0, '赠送金额必须保持为零')
  equal(paymentSummary.payCountMap.gift, 1, '赠送订单必须计入收款方式单数')
  equal(paymentSummary.payCountMap.wechat, 1, '普通订单必须计入收款方式单数')

  const removed = store.addGoods({ name: '待删', price: 100, cost: null, stock: 0 })
  store.removeGoods(removed.id)
  store.flush()
  ok(
    memory['stall:state_v2'].tombstones.some((item) => item.id === removed.id),
    '删除墓碑必须持久化'
  )

  store.setMode('team')
  store.resetAll()
  store.updateSettings({ allowNegativeStock: true })
  equal(store.getState().shop.settings.allowNegativeStock, false, '多人版必须强制禁止超卖')
  store.updateShop({ name: '保留的摊位', businessEpoch: 4 })
  store.updateSettings({
    roundOffRule: 'floor_yuan',
    payQrWechat: 'cloud://keep-qr',
    checkoutProfitExpanded: true
  })
  store.addGoods({ name: '清除前商品', price: 100, cost: 50, stock: 1 })
  store.getState().orders.push({ id: 'old-order' })
  store.getState().logs.push({ id: 'old-log' })
  store.getState().hangs.push({ id: 'old-hang', items: [] })
  store.getState().tombstones.push({ id: 'old-product', version: 1 })
  store.resetBusinessData({ businessEpoch: 5, resetAt: 123456, defaultCategoryVersion: 1 })
  const resetState = store.getState()
  equal(resetState.shop.name, '保留的摊位', '经营数据重置必须保留摊位名称')
  equal(resetState.shop.settings.roundOffRule, 'floor_yuan', '经营数据重置必须保留收银设置')
  equal(resetState.shop.settings.payQrWechat, 'cloud://keep-qr', '经营数据重置必须保留收款码')
  equal(resetState.shop.settings.checkoutProfitExpanded, true, '经营数据重置必须保留成本毛利展开偏好')
  equal(resetState.shop.businessEpoch, 5, '经营数据重置必须更新数据代次')
  equal(resetState.goods.length, 0, '经营数据重置必须清空商品')
  equal(resetState.orders.length, 0, '经营数据重置必须清空订单')
  equal(resetState.logs.length, 0, '经营数据重置必须清空库存流水')
  equal(resetState.hangs.length, 0, '经营数据重置必须清空本地挂单')
  equal(resetState.tombstones.length, 0, '经营数据重置必须清空删除墓碑')
  equal(resetState.categories.length, 1, '经营数据重置后只能保留默认分类')
  equal(resetState.categories[0].id, 'cat_default', '经营数据重置必须恢复默认分类')

  const auth = require('../core/auth')
  const cloud = require('../core/cloud')
  const sync = require('../core/sync')
  auth.saveProfile({ name: '重名成员', role: 'staff', nameIssue: '' })
  cloud.setShopId('name-conflict-shop')
  equal(
    sync.handleNameConflict({ code: 'NAME_CONFLICT', message: '称呼重复' }),
    true,
    '云端发现重名后必须触发多人模式封禁'
  )
  equal(store.getMode(), 'single', '重名称呼必须被强制退出多人模式')
  equal(auth.getProfile().name, '', '重名称呼必须清除本地登录名称')
  equal(auth.getProfile().role, '', '重名称呼必须清除本地角色')
  equal(auth.getProfile().nameIssue, '称呼重复', '重名原因必须保留到重新登录页面')

  store.setMode('team')
  store.resetAll()
  auth.saveProfile({ name: '测试店长', role: 'owner', nameIssue: '' })
  cloud.setShopId('stale-shop-id')
  store.addGoods({ name: '旧摊位缓存', price: 100, cost: 50, stock: 1 })
  equal(sync.handleMembershipError({ code: 'NETWORK' }), false, '网络错误不能清除摊位绑定')
  equal(cloud.getShopId(), 'stale-shop-id', '网络错误后必须保留摊位绑定')
  equal(sync.handleMembershipError({ code: 'NO_SHOP' }), true, '失效摊位必须触发本地解绑')
  equal(cloud.getShopId(), '', '失效摊位必须清除旧 shopId')
  equal(auth.getProfile().role, '', '失效摊位必须清除旧角色')
  equal(store.getMode(), 'single', '失效摊位必须自动返回单人版')
  store.setMode('team')
  equal(store.getState().goods.length, 0, '失效摊位必须清除旧共享数据缓存')
  store.setMode('single')
}

function testStaticSecurityBoundaries() {
  const syncSource = fs.readFileSync(path.join(root, 'cloudfunctions/sync/index.js'), 'utf8')
  const checkoutSource = fs.readFileSync(path.join(root, 'cloudfunctions/checkout/index.js'), 'utf8')
  const shopSource = fs.readFileSync(path.join(root, 'cloudfunctions/shop/index.js'), 'utf8')
  const checkoutPage = fs.readFileSync(path.join(root, 'pages/checkout/index.js'), 'utf8')
  const settingsPage = fs.readFileSync(path.join(root, 'pages/settings/index.js'), 'utf8')
  const settingsMarkup = fs.readFileSync(path.join(root, 'pages/settings/index.wxml'), 'utf8')
  const loginPage = fs.readFileSync(path.join(root, 'pages/login/index.js'), 'utf8')
  const checkoutMarkup = fs.readFileSync(path.join(root, 'pages/checkout/index.wxml'), 'utf8')
  const checkoutStyle = fs.readFileSync(path.join(root, 'pages/checkout/index.wxss'), 'utf8')
  const diagnosticsSource = fs.readFileSync(path.join(root, 'core/diagnostics.js'), 'utf8')
  const diagnosticsPage = fs.readFileSync(path.join(root, 'pages/diagnostics/index.js'), 'utf8')
  const diagnosticsMarkup = fs.readFileSync(path.join(root, 'pages/diagnostics/index.wxml'), 'utf8')
  const helpMarkup = fs.readFileSync(path.join(root, 'pages/help/index.wxml'), 'utf8')
  const aboutMarkup = fs.readFileSync(path.join(root, 'pages/about/index.wxml'), 'utf8')
  const minePage = fs.readFileSync(path.join(root, 'pages/mine/index.js'), 'utf8')
  const orderListPage = fs.readFileSync(path.join(root, 'pages/orders/list.js'), 'utf8')
  const orderListMarkup = fs.readFileSync(path.join(root, 'pages/orders/list.wxml'), 'utf8')
  const clientSyncSource = fs.readFileSync(path.join(root, 'core/sync.js'), 'utf8')
  const clientCloudSource = fs.readFileSync(path.join(root, 'core/cloud.js'), 'utf8')
  const reportSource = fs.readFileSync(path.join(root, 'cloudfunctions/report/index.js'), 'utf8')
  const appSource = fs.readFileSync(path.join(root, 'app.js'), 'utf8')
  ok(syncSource.includes('UNSUPPORTED_WRITE'), '同步接口必须显式拒绝订单/流水写入')
  ok(syncSource.includes('requireOwner(member)'), '商品与分类推送必须校验店长权限')
  ok(checkoutSource.includes('db.runTransaction'), '库存写入必须使用服务端事务')
  ok(checkoutSource.includes('requestHash'), '结算幂等必须校验请求内容')
  ok(
    checkoutSource.includes('orderDocumentId(shopId, orderId)'),
    '订单云端文档 ID 必须带摊位作用域'
  )
  ok(syncSource.includes('resourceDocumentId(shopId, id)'), '商品/分类文档 ID 必须带摊位作用域')
  ok(syncSource.includes('return db.runTransaction'), '商品/分类版本校验必须在事务中')
  ok(syncSource.includes('referencedAt'), '商品写入必须触碰分类版本以防并发删除')
  ok(checkoutSource.includes('clientOperationId'), '库存操作必须具备客户端幂等号')
  ok(checkoutSource.includes('inventoryReplay'), '库存重试必须读取幂等结果')
  ok(checkoutSource.includes("action === 'reserve'"), '亮码前必须先锁定库存')
  ok(checkoutSource.includes("action === 'activateHold'"), '库存锁必须经过云端二次确认后才能亮码')
  ok(checkoutSource.includes("action === 'holdStatus'"), '超时后必须能够查询库存锁和订单状态')
  ok(checkoutSource.includes("action === 'finalize'"), '顾客付款后必须提交库存锁')
  ok(checkoutSource.includes("action === 'cancelHold'"), '取消亮码必须释放库存锁')
  ok(checkoutSource.includes('RESERVATION_PROTOCOL_VERSION = 3'), '多人亮码协议必须升级到第三版')
  ok(checkoutSource.includes('displayPermit'), '完成订单必须校验云端亮码许可')
  ok(checkoutSource.includes('TRANSACTION_RETRY_LIMIT = 3'), '库存事务冲突必须自动重试')
  ok(checkoutSource.includes("error: 'STOCK_BUSY'"), '冲突重试耗尽必须返回可识别错误')
  ok(checkoutSource.includes("status: 'hold_cancelled'"), '取消先到时必须写入防迟到库存锁墓碑')
  ok(syncSource.includes("order.status !== 'hold_cancelled'"), '取消墓碑不得同步为经营订单')
  ok(checkoutSource.includes("action === 'maintainHolds'"), '云端必须提供过期库存锁维护入口')
  ok(checkoutSource.includes("action === 'holdHealth'"), '云端必须提供只读库存锁与流水健康检查')
  ok(checkoutSource.includes("status: 'hold_expired'"), '过期亮码订单必须转为内部维护状态')
  ok(syncSource.includes("order.status !== 'hold_expired'"), '过期库存锁标记不得同步为经营订单')
  ok(checkoutSource.includes('HOLD_MAINTENANCE_LEASE_MS'), '多设备后台维护必须具备摊位级租约')
  ok(checkoutSource.includes('HOLD_TOMBSTONE_TTL_MS'), '迟到请求墓碑必须延迟清理')
  ok(clientSyncSource.includes("action: 'maintainHolds'"), '多人同步引擎必须定期触发库存锁维护')
  ok(clientSyncSource.includes('HOLD_MAINTENANCE_INTERVAL'), '客户端库存锁维护必须限频')
  const holdHealthBlock = checkoutSource.slice(
    checkoutSource.indexOf('async function doHoldHealth'),
    checkoutSource.indexOf('async function doMigrateCredit')
  )
  const voidOrderBlock = checkoutSource.slice(
    checkoutSource.indexOf('async function doVoid'),
    checkoutSource.indexOf('/* ------------------------------ 赊账结清')
  )
  ok(holdHealthBlock.length > 0, '必须能定位只读健康检查实现')
  ok(!/\.(?:set|update|remove)\s*\(/.test(holdHealthBlock), '健康检查不得修改订单、库存或流水')
  ok(holdHealthBlock.includes("outboxId(shopId, 'sale'"), '健康检查必须核对成交订单对应库存流水')
  ok(holdHealthBlock.includes('engine.needsSaleOutbox(order)'), '健康检查必须排除未跟踪库存的成交订单')
  ok(holdHealthBlock.includes('shop.businessResetting === true'), '健康检查必须避开经营数据清除窗口')
  ok(holdHealthBlock.includes('epochOf(event && event.businessEpoch)'), '健康检查必须校验经营数据代次')
  ok(checkoutSource.includes('delete payload.operator'), '结构化审计日志不得记录完整 OpenID')
  ok(checkoutPage.includes('validateHoldPayload(data, activated, requestStartedAt)'), '客户端亮码前必须严格验证库存锁响应')
  ok(checkoutPage.includes("setCheckoutStage('finalizing'"), '点击顾客已付款后必须立即关闭二维码')
  ok(checkoutPage.includes('recoverReserveTimeout'), '锁库存超时必须查单确认，不能凭超时响应亮码')
  ok(checkoutPage.includes('checkoutStage'), '结算流程必须使用显式状态机隔离异步响应')
  ok(checkoutSource.includes("action === 'diagnose'"), '小程序自检必须具备只读云端诊断入口')
  ok(shopSource.includes('removeMemberAtomic'), '移除成员与成员数更新必须原子化')
  ;[
    ['shop', shopSource],
    ['sync', syncSource],
    ['checkout', checkoutSource]
  ].forEach(([name, source]) => {
    ok(source.includes('async function getDocumentData'), name + ' 必须兼容文档不存在的 SDK 异常')
    ok(source.includes("message.indexOf('document.get:fail')"), name + ' 不得吞掉其他数据库错误')
  })
  ok(
    shopSource.includes("getDocumentData(transaction.collection('shop_codes').doc(code))"),
    '加入摊位必须在事务中复核邀请码'
  )
  ok(shopSource.includes("code: isOwner ? shop.code : ''"), '服务端不得向店员泄露摊位码')
  ok(checkoutPage.includes('const d = this.discountState()'), '多人版结算必须初始化折扣状态')
  ok(checkoutPage.includes('paymentQr.get()'), '关闭共享后结算必须读取本机私有收款码')
  ok(shopSource.includes('if (!result.syncOwnerPaymentQr)'), '关闭共享后摊位接口不得下发店主收款码')
  ok(syncSource.includes('sharedSettings(shop.settings)'), '同步接口必须过滤收款码共享状态')
  ok(clientSyncSource.includes("'syncOwnerPaymentQr'"), '客户端同步必须接收收款码共享开关')
  ok(settingsPage.includes("guardOwner('仅店长可切换收款码同步方式')"), '共享开关必须仅限店长')
  ok(reportSource.includes("action === 'cashierStats'"), '必须提供只读收银员统计接口')
  ok(reportSource.includes("action === 'turnover'"), '必须提供只读全店流水汇总接口')
  ok(reportSource.includes(".aggregate()"), '收银员统计必须在云端聚合，不能依赖本地 1000 单缓存')
  ok(!reportSource.includes('creditPhone'), '收银员排名接口不得返回顾客手机号')
  ok(
    orderListPage.includes("role === 'owner' || role === 'staff'"),
    '全店流水概览必须同时对店长和店员展示'
  )
  ok(
    orderListPage.includes("action: 'turnover'") && orderListPage.includes('data.totals'),
    '多人模式今日及所选周期全店流水必须来自云端完整统计'
  )
  ok(reportSource.includes('my: {'), '今日全店流水接口必须同时返回当前成员本人汇总')
  ok(reportSource.includes('store: {'), '今日全店流水接口必须返回全店完整汇总')
  ok(orderListPage.includes('isOwnerStorePrimary'), '店长必须以全店汇总作为左侧主面板')
  ok(orderListMarkup.includes("isOwnerStorePrimary ? '我的流水'"), '店长右侧必须显示本人流水')
  ok(orderListPage.includes('applyPersonalCashierStats'), '店长个人流水必须使用云端本人汇总')
  ok(orderListMarkup.includes('我的流水'), '多人个人数据必须明确标为“我的流水”')
  ok(orderListMarkup.includes('全店今日流水'), '顶部必须展示今日全店流水')
  ok(orderListMarkup.includes('全店数据暂不可用'), '云端失败时不得用本地缓存冒充全店数据')
  ok(orderListPage.includes("tab: 'stats'"), '账本进入后必须默认显示统计')
  ok(
    orderListMarkup.indexOf('data-tab="stats"') < orderListMarkup.indexOf('data-tab="orders"'),
    '账本页必须左侧显示统计、右侧显示明细'
  )
  ok(shopSource.includes("action === 'clearBusinessData'"), '必须提供店长清除经营数据接口')
  ok(shopSource.includes("const owner = await requireOwner(OPENID)"), '清除经营数据必须服务端校验店长')
  ;['products', 'categories', 'stock_snap', 'orders', 'stock_outbox'].forEach((name) => {
    ok(shopSource.includes("'" + name + "'"), '清除经营数据必须覆盖 ' + name)
  })
  ok(shopSource.includes("where({ shopId }).remove()"), '经营数据必须按摊位范围批量删除')
  ok(shopSource.includes("resourceId: 'cat_default'"), '清除后云端必须重建默认分类')
  ok(shopSource.includes('businessResetting: true'), '清除期间必须开启云端维护锁')
  ok(shopSource.includes("action === 'dissolveShop'"), '必须提供店长解散摊位接口')
  ok(shopSource.includes("event.confirmation || ''"), '云端解散接口必须再次校验确认文字')
  ok(shopSource.includes('unsettledCreditCount'), '解散摊位前必须拦截未结清赊账')
  ok(shopSource.includes('activePaymentHolds'), '解散摊位前必须拦截有效库存锁')
  ok(shopSource.includes('cloud.deleteFile'), '解散摊位必须删除共享收款码文件')
  ;['members', 'member_names', 'shop_codes', 'shops'].forEach((name) => {
    ok(shopSource.includes("collection('" + name + "')"), '解散摊位必须清理 ' + name)
  })
  ok(minePage.includes('解散摊位（删除全部数据）'), '店长多人收银菜单必须提供解散入口')
  ok(minePage.includes("!== '解散摊位'"), '解散摊位必须要求输入确认文字')
  ok(minePage.includes("action: 'dissolveShop'"), '解散确认后必须调用云端解散接口')
  ok(clientSyncSource.includes("store.setMode('single')"), '摊位失效后必须自动返回单人版')
  ok(clientSyncSource.includes('已退出多人收银'), '店员自动解绑后必须显示提示弹窗')
  ok(syncSource.includes("throw fail('DATA_RESET'"), '旧设备同步必须被数据代次拦截')
  ok(checkoutSource.includes("throw engine.fail('DATA_RESET'"), '旧设备结算必须被数据代次拦截')
  equal(
    (checkoutSource.match(/await assertBusinessReady\(transaction, shopId, event\)/g) || []).length,
    11,
    '结算、亮码、库存与后台维护事务都必须校验数据代次'
  )
  ok(clientSyncSource.includes('store.resetBusinessData'), '其他成员设备必须自动清除旧经营缓存')
  ok(clientCloudSource.includes("name === 'sync' || name === 'checkout'"), '同步和结算请求必须携带数据代次')
  ok(voidOrderBlock.includes("if (order.status !== 'paid')"), '撤单接口必须拒绝过期库存锁等内部订单状态')
  ok(settingsPage.includes("action: 'clearBusinessData'"), '设置页必须调用云端清除接口')
  ok(settingsPage.includes("!== '清空'"), '清除经营数据必须要求二次文字确认')
  ok(shopSource.includes("collection('member_names')"), '成员称呼必须使用云端唯一占位集合')
  ok(shopSource.includes('reserveMemberName'), '创建、加入和改名必须原子占用称呼')
  ok(shopSource.includes('releaseMemberName'), '成员退出或改名必须释放旧称呼')
  ok(shopSource.includes("fail('NAME_TAKEN'"), '重名称呼必须返回明确错误')
  ok(loginPage.includes('memberName.validate'), '称呼保存前必须执行客户端格式校验')
  ok(loginPage.includes("title: '称呼保存失败'"), '云端拒绝重名后不得静默保存本地称呼')
  ok(settingsPage.includes('onCheckoutProfitExpanded'), '设置页必须提供成本毛利默认展开开关')
  ok(settingsMarkup.includes('checkoutProfitExpanded'), '成本毛利展开开关必须绑定到界面')
  ok(checkoutPage.includes('settings.checkoutProfitExpanded'), '结算页必须读取成本毛利展开偏好')
  ok(checkoutMarkup.includes("popupCompact ? 'compact'"), '长折扣金额输入必须切换紧凑字号')
  ok(checkoutStyle.includes('width: 0;'), '折扣金额输入必须允许在弹窗中正确收缩')
  ok(checkoutStyle.includes('.modal-input.compact'), '长折扣金额必须具备紧凑样式')
  ;[checkoutSource, syncSource, reportSource].forEach((source, index) => {
    ok(source.includes('memberGuard.assertAllowed(db, member)'), '云端业务接口必须实时拦截重名称呼 #' + index)
  })
  ok(shopSource.includes('nameBlocked: !!nameIssue'), '成员信息检查必须持久化重名封禁状态')
  ok(clientSyncSource.includes('handleNameConflict'), '同步发现重名后必须强制退出多人模式')
  ok(appSource.includes("cloud.call('shop', { action: 'info' })"), '进入多人模式前必须先向云端校验称呼')
  ok(appSource.includes("store.setMode('single')"), '启动时发现重名必须退出多人模式')
  ok(diagnosticsSource.includes("group: '应用配置'"), '小程序自检必须检查本地收银配置')
  ok(diagnosticsSource.includes('networkCheck()'), '小程序自检必须检查当前网络状态')
  ok(diagnosticsSource.includes('capabilities.memberNameGuard'), '小程序自检必须识别称呼唯一拦截能力')
  ok(diagnosticsSource.includes('capabilities.clearBusinessData'), '小程序自检必须识别清除经营数据能力')
  ok(diagnosticsSource.includes('capabilities.dissolveShop'), '店长自检必须识别解散摊位能力')
  ok(diagnosticsSource.includes('data.nameConflictGuard'), '小程序自检必须识别结算重名硬拦截能力')
  ok(diagnosticsSource.includes('data.activationSupported'), '小程序自检必须识别亮码二次确认能力')
  ok(diagnosticsSource.includes('data.holdStatusSupported'), '小程序自检必须识别超时查单能力')
  ok(diagnosticsSource.includes('data.transactionRetryLimit'), '小程序自检必须识别库存事务冲突重试能力')
  ok(diagnosticsSource.includes("action: 'holdHealth'"), '小程序自检必须执行只读库存锁健康检查')
  ok(diagnosticsSource.includes('data.missingSaleOutbox'), '小程序自检必须识别成交订单缺少库存流水')
  ok(diagnosticsSource.includes('data.mismatchedSaleOutbox'), '小程序自检必须识别库存流水商品数量不一致')
  ok(diagnosticsSource.includes('data.strictReservationRequired'), '小程序自检必须检查第三版亮码锁硬拦截')
  ok(diagnosticsSource.includes('data.cancelTombstoneOnExistingHold'), '小程序自检必须检查取消库存锁墓碑')
  ok(diagnosticsSource.includes('capabilities.pagedBusinessClear'), '店长自检必须检查经营数据分批清除能力')
  ok(diagnosticsPage.includes('diagnosticLog.exportFile'), '自检页面必须能生成本机排障文件')
  ok(diagnosticsMarkup.includes('导出本地日志'), '自检页面必须提供日志导出入口')
  ok(diagnosticsSource.includes('自检不会自动伪造流水'), '发现缺失流水时不得自动伪造修复')
  ok(diagnosticsSource.includes('status.lastMaintenanceError'), '小程序自检必须提示后台库存锁维护失败')
  ok(diagnosticsSource.includes("roles: ['owner']"), '小程序自检必须包含店长专属检查')
  ok(diagnosticsSource.includes("roles: ['staff']"), '小程序自检必须包含店员专属检查')
  ok(diagnosticsSource.includes("id: 'owner-management'"), '店长自检必须验证管理权限')
  ok(diagnosticsSource.includes("id: 'staff-boundary'"), '店员自检必须验证权限边界')
  ok(
    diagnosticsSource.includes("action: 'turnover'"),
    '店员自检必须验证全店流水只读接口'
  )
  ok(diagnosticsSource.includes('activeTasks'), '自检必须按当前角色筛选检查项目')
  ok(diagnosticsMarkup.includes('scopeText'), '自检页面必须说明当前角色的检查范围')
  ok(diagnosticsMarkup.includes('全程只读'), '小程序自检必须明确说明不会修改业务数据')
  ok(!helpMarkup.includes('为什么要走这个渠道'), '反馈页必须删除“为什么要走这个渠道”')
  ok(helpMarkup.includes('亮码收款前会先在云端锁定库存 5 分钟'), '帮助页必须说明多人库存锁规则')
  ok(helpMarkup.includes('单人版数据只保存在原手机'), '帮助页必须正确说明单人版数据范围')
  ok(helpMarkup.includes('多人版的商品、分类、订单和库存以云端为准'), '帮助页必须正确说明多人版数据范围')
  ok(aboutMarkup.includes('本版源码已在 GitHub 以 MIT 许可证公开'), '关于页必须说明开源许可')
  ok(aboutMarkup.includes('市销二班双十一牛逼克拉斯小组'), '关于页特别鸣谢不得被修改')
  ok(orderListPage.includes('sum.payCountMap'), '收款方式占比必须按订单数统计，不能只按金额')
  ok(orderListMarkup.includes('按订单数'), '收款方式必须标明占比统计口径')
  ok(orderListMarkup.includes('{{item.count}}单'), '收款方式必须显示各方式订单数')
  ok(orderListMarkup.includes('{{item.metricText}}'), '收银员排名必须随所选指标切换主数值')
  ok(orderListMarkup.includes('{{item.metricLabel}}占比'), '收银员排名必须明确占比口径')
}

function testPaymentQrSharingModes() {
  const store = require('../core/store')
  const paymentQr = require('../core/payment-qr')
  const auth = require('../core/auth')
  const cloud = require('../core/cloud')
  const checkoutFile = path.join(root, 'pages/checkout/index.js')
  const settingsFile = path.join(root, 'pages/settings/index.js')
  let definition = null

  global.Page = (value) => {
    definition = value
  }
  delete require.cache[require.resolve(checkoutFile)]
  require(checkoutFile)
  delete require.cache[require.resolve(checkoutFile)]

  store.setMode('team')
  store.resetAll()
  equal(
    store.getState().shop.settings.syncOwnerPaymentQr,
    true,
    '多人版必须默认开启店主收款码共享'
  )
  const goods = store.addGoods({ name: '收款码模式测试品', price: 100, cost: 50, stock: 2 })
  ok(store.addToCart(goods.id).ok, '收款码模式测试商品应能加入购物车')
  store.updateSettings({ payQrWechat: 'cloud://owner-wechat', syncOwnerPaymentQr: true })
  ok(paymentQr.set('wechat', 'wxfile://device-wechat'), '本机私有收款码应能保存')

  const page = Object.assign({}, definition, {
    data: clone(definition.data),
    lines: [],
    setData(patch, callback) {
      this.data = Object.assign({}, this.data, patch)
      if (callback) callback()
    }
  })
  page.data.payMethod = 'wechat'
  page.reload()
  equal(page.data.qrSrc, 'cloud://owner-wechat', '开启共享时必须使用店主云端收款码')

  store.updateSettings({ syncOwnerPaymentQr: false })
  page.reload()
  equal(page.data.qrSrc, 'wxfile://device-wechat', '关闭共享时必须使用当前手机私有收款码')

  store.updateSettings({ syncOwnerPaymentQr: true })
  page.reload()
  equal(page.data.qrSrc, 'cloud://owner-wechat', '重新开启共享后必须恢复店主收款码')
  equal(paymentQr.get().wechat, 'wxfile://device-wechat', '切换共享模式不能删除本机私有收款码')

  let settingsDefinition = null
  let chooseCount = 0
  let cloudUploadCount = 0
  global.Page = (value) => {
    settingsDefinition = value
  }
  global.wx.chooseImage = (options) => {
    chooseCount++
    options.success({ tempFilePaths: ['wxfile://temporary-alipay'] })
  }
  global.wx.saveFile = (options) => {
    options.success({ savedFilePath: 'wxfile://saved-alipay' })
  }
  global.wx.removeSavedFile = () => {}
  global.wx.showToast = () => {}
  const originalUploadShopImage = cloud.uploadShopImage
  cloud.uploadShopImage = () => {
    cloudUploadCount++
    return Promise.resolve('cloud://unexpected')
  }

  delete require.cache[require.resolve(settingsFile)]
  require(settingsFile)
  delete require.cache[require.resolve(settingsFile)]
  auth.saveProfile({ name: '测试店员', role: 'staff' })
  store.updateSettings({ syncOwnerPaymentQr: false })
  const settingsPage = Object.assign({}, settingsDefinition, {
    data: clone(settingsDefinition.data),
    setData(patch, callback) {
      this.data = Object.assign({}, this.data, patch)
      if (callback) callback()
    }
  })
  settingsPage.reload()
  equal(settingsPage.data.qrCanEdit, true, '关闭共享后店员必须能维护本机收款码')
  settingsPage.pickQr({ currentTarget: { dataset: { which: 'alipay' } } })
  equal(paymentQr.get().alipay, 'wxfile://saved-alipay', '店员私有收款码必须只保存到本机')
  equal(cloudUploadCount, 0, '关闭共享后私有收款码不得上传云端')

  store.updateSettings({ syncOwnerPaymentQr: true })
  settingsPage.reload()
  equal(settingsPage.data.qrCanEdit, false, '开启共享后店员不得修改店主收款码')
  settingsPage.pickQr({ currentTarget: { dataset: { which: 'alipay' } } })
  equal(chooseCount, 1, '开启共享后店员不应进入图片选择流程')
  cloud.uploadShopImage = originalUploadShopImage
}

function testStockRaceClearsOnlyLosingCart() {
  const store = require('../core/store')
  const checkoutFile = path.join(root, 'pages/checkout/index.js')
  let definition = null
  let modal = null
  let navigateBackCount = 0

  global.Page = (value) => {
    definition = value
  }
  global.wx.showModal = (options) => {
    modal = options
    if (options.success) options.success({ confirm: true })
  }
  global.wx.navigateBack = () => {
    navigateBackCount++
  }

  delete require.cache[require.resolve(checkoutFile)]
  require(checkoutFile)
  delete require.cache[require.resolve(checkoutFile)]
  ok(definition && typeof definition.onCheckoutFail === 'function', '结算页必须提供失败处理')

  const page = Object.assign({}, definition, {
    data: clone(definition.data),
    lines: [],
    lastResult: {},
    _holdActive: false,
    _holdTimer: null,
    _clientOrderId: 'race_order',
    setData(patch, callback) {
      this.data = Object.assign({}, this.data, patch)
      if (callback) callback()
    }
  })

  store.resetAll()
  const losingGoods = store.addGoods({ name: '抢购测试品', price: 100, cost: 50, stock: 1 })
  ok(store.addToCart(losingGoods.id).ok, '抢库存测试商品应能加入购物车')
  page.onCheckoutFail({
    code: 'SHORT',
    detail: { name: '抢购测试品', remain: 0, want: 1 }
  })
  equal(store.getState().cart.items.length, 0, '未抢到库存的一方必须清空整车商品')
  equal(navigateBackCount, 1, '清空后必须退出本次结算')
  ok(modal && modal.title.indexOf('购物车已清空') >= 0, '必须明确提示购物车已清空')

  store.resetAll()
  const retainedGoods = store.addGoods({ name: '网络异常保留品', price: 100, cost: 50, stock: 1 })
  ok(store.addToCart(retainedGoods.id).ok, '网络异常测试商品应能加入购物车')
  page.onCheckoutFail({ code: 'TIMEOUT', message: '网络超时' })
  equal(store.getState().cart.items.length, 1, '网络异常不能误清空购物车')

  let retryCount = 0
  page.onCheckoutFail({ code: 'STOCK_BUSY', message: '库存繁忙' }, () => retryCount++)
  equal(store.getState().cart.items.length, 1, '事务冲突不能误清空购物车')
  equal(retryCount, 1, '库存事务冲突必须允许收银员重新确认')
}

function testQrHoldValidationContract() {
  const checkoutFile = path.join(root, 'pages/checkout/index.js')
  let definition = null
  global.Page = (value) => {
    definition = value
  }
  delete require.cache[require.resolve(checkoutFile)]
  require(checkoutFile)
  delete require.cache[require.resolve(checkoutFile)]

  const page = Object.assign({}, definition, {
    data: clone(definition.data),
    _clientOrderId: 'order_validation_1',
    _attemptId: 'attempt_validation_1',
    lastResult: {
      items: [
        { goodsId: 'goods_a', qty: 1 },
        { goodsId: 'goods_a', qty: 2 },
        { goodsId: 'goods_b', qty: 1 }
      ]
    },
    setData(patch) {
      this.data = Object.assign({}, this.data, patch)
    }
  })
  const valid = {
    id: 'order_validation_1',
    clientOrderId: 'order_validation_1',
    status: 'pending_payment',
    reservationProtocolVersion: 3,
    attemptId: 'attempt_validation_1',
    requestHash: 'hash',
    holdToken: 'token',
    displayPermit: 'permit',
    activatedAt: Date.now(),
    holdExpiresAt: Date.now() + 60000,
    items: [
      { goodsId: 'goods_a', qty: 3 },
      { goodsId: 'goods_b', qty: 1 }
    ]
  }
  equal(page.validateHoldPayload(valid, true), '', '完整且匹配的云端库存锁才允许亮码')
  equal(
    page.validateHoldPayload(
      Object.assign({}, valid, {
        serverTime: Date.now() - 120000,
        holdExpiresAt: Date.now() - 60000
      }),
      true
    ),
    '',
    '手机时钟偏快时必须以云端时间判断库存锁是否有效'
  )
  equal(
    page.validateHoldPayload(Object.assign({}, valid, { displayPermit: '' }), true),
    '缺少亮码许可',
    '缺少云端亮码许可时必须拒绝亮码'
  )
  equal(
    page.validateHoldPayload(Object.assign({}, valid, { id: 'other', clientOrderId: 'other' }), true),
    '库存锁订单号不一致',
    '其他异步请求的库存锁不得串入当前结算'
  )
  equal(
    page.validateHoldPayload(Object.assign({}, valid, { holdExpiresAt: Date.now() - 1 }), true),
    '库存锁已经过期',
    '过期库存锁不得亮码'
  )
  const delayedServerTime = Date.now() - 5 * 60 * 1000
  equal(
    page.validateHoldPayload(
      Object.assign({}, valid, {
        serverTime: delayedServerTime,
        holdExpiresAt: delayedServerTime + 5 * 60 * 1000
      }),
      true,
      delayedServerTime
    ),
    '库存锁已经过期',
    '云端许可响应延迟到库存锁到期后不能亮码'
  )
  equal(
    page.validateHoldPayload(Object.assign({}, valid, { serverTime: Date.now() }), true, Date.now()),
    '',
    '及时返回的云端许可仍应允许亮码'
  )
  equal(
    page.validateHoldPayload(Object.assign({}, valid, { serverTime: null }), true, Date.now()),
    '云端时间缺失',
    '云端未返回时间时不得推算亮码有效期'
  )
  equal(
    page.validateHoldPayload(
      Object.assign({}, valid, { items: [{ goodsId: 'goods_a', qty: 2 }, { goodsId: 'goods_b', qty: 1 }] }),
      true
    ),
    '库存锁商品或数量与购物车不一致',
    '云端锁定数量与购物车不一致时不得亮码'
  )
}

function testQrHoldBackgroundLifecycle() {
  const checkoutFile = path.join(root, 'pages/checkout/index.js')
  const cloud = require('../core/cloud')
  const originalCall = cloud.call
  const originalPage = global.Page
  const originalModal = global.wx && global.wx.showModal
  let definition = null
  let cancelCalls = 0
  let activations = 0
  let modal = null
  global.Page = (value) => { definition = value }
  global.wx.showModal = (options) => { modal = options }
  cloud.call = () => { cancelCalls++; return Promise.resolve({}) }
  try {
    delete require.cache[require.resolve(checkoutFile)]
    require(checkoutFile)
    delete require.cache[require.resolve(checkoutFile)]
    const page = Object.assign({}, definition, {
      data: Object.assign({}, definition.data, {
        checkoutStage: 'qr_visible', qrShow: true, holdActive: true
      }),
      lines: [{}],
      _pageAlive: true,
      _checkoutGeneration: 1,
      _clientOrderId: 'order_background',
      _holdActive: true,
      _attemptId: 'attempt_background',
      _leavingAfterSuccess: false,
      setData(patch) { this.data = Object.assign({}, this.data, patch) },
      reload() { this.lines = [{}] },
      activateQrHold(generation) {
        equal(generation, this._checkoutGeneration, '返回前台只能使用当前结算代次')
        activations++
      }
    })
    page.onHide()
    equal(cancelCalls, 0, '亮码后切后台不能自动释放库存锁')
    equal(page.data.qrShow, false, '切后台必须先隐藏二维码')
    equal(page._resumeHoldOnShow, true, '返回前台前需重新确认库存锁')
    page.onShow()
    equal(activations, 1, '返回前台必须重新请求云端亮码许可')
    page.keepHiddenHoldForRetry(new Error('网络断开'), page._checkoutGeneration)
    equal(page._holdActive, true, '核验超时不能遗失可能已经付款的库存锁')
    equal(page.data.qrShow, false, '核验失败时二维码仍须隐藏')
    ok(modal && modal.title === '收款状态待核验', '核验失败应提示重新核验')
    page.onUnload()
    equal(cancelCalls, 0, '页面被系统销毁时不能释放可能已扫码的库存锁')

    page._pageAlive = true
    page._holdActive = false
    page._clientOrderId = 'order_not_visible'
    page.data.checkoutStage = 'reserving'
    page.cancelQrHold = () => { cancelCalls++ }
    page.onHide()
    equal(cancelCalls, 1, '尚未亮码的库存锁仍可在离开时释放')
  } finally {
    cloud.call = originalCall
    global.Page = originalPage
    global.wx.showModal = originalModal
  }
}

function testDiagnosticLogExport() {
  const previousWx = global.wx
  const previousPage = global.Page
  const storageMap = {}
  let written = null
  let shared = null
  global.wx = {
    env: { USER_DATA_PATH: 'wxfile://user' },
    getStorageSync(key) { return storageMap[key] },
    setStorageSync(key, value) { storageMap[key] = clone(value) },
    getFileSystemManager() {
      return {
        writeFileSync(path, content, encoding) { written = { path, content, encoding } }
      }
    },
    shareFileMessage(options) {
      shared = options
      options.complete({ errMsg: 'shareFileMessage:ok' })
    }
  }
  try {
    const log = require('../core/diagnostic-log')
    equal(log.record('cloud_response', {
      service: 'checkout', action: 'reserve', code: 'SHORT', orderId: 'o_safe',
      holdToken: 'secret-token', displayPermit: 'secret-permit',
      creditPhone: '13800138000', customerName: '顾客甲',
      durationMs: 170
    }), true, '本机日志应能写入')
    storageMap['stall:diagnostic_log_v1'][0].creditPhone = '13800138000'
    const result = log.exportFile('正式版v0.9.5')
    equal(result.ok, true, '本机日志应能生成文件')
    equal(written.path, 'wxfile://user/stall-diagnostic-log.txt', '日志必须写入用户文件目录')
    equal(written.encoding, 'utf8', '日志必须使用 UTF-8 编码')
    ok(written.content.includes('"code":"SHORT"'), '导出日志必须保留排障错误码')
    ok(written.content.includes('"orderId":"o_safe"'), '导出日志必须保留订单关联号')
    ;['secret-token', 'secret-permit', '13800138000', '顾客甲'].forEach((secret) => {
      ok(!written.content.includes(secret), '本机日志不得导出敏感字段')
    })
    for (let index = 0; index < log.LIMIT + 5; index++) {
      log.record('event_' + index)
    }
    equal(log.read().length, log.LIMIT, '排障日志必须限制本机条数')
    let definition = null
    global.Page = (value) => { definition = value }
    const pagePath = require.resolve('../pages/diagnostics/index')
    delete require.cache[pagePath]
    require(pagePath)
    delete require.cache[pagePath]
    const page = Object.assign({}, definition, {
      data: { exportingLog: false },
      setData(patch) { this.data = Object.assign({}, this.data, patch) }
    })
    page.exportLocalLog()
    equal(shared.filePath, written.path, '自检按钮必须转发刚生成的本机日志文件')
    equal(page.data.exportingLog, false, '转发结束后按钮状态必须恢复')
  } finally {
    global.wx = previousWx
    global.Page = previousPage
  }
}

function testMiniProgramModuleLoading() {
  const definitions = []
  global.Page = (definition) => definitions.push(['Page', definition])
  global.Component = (definition) => definitions.push(['Component', definition])
  global.App = (definition) => definitions.push(['App', definition])
  global.getApp = () => ({ globalData: {} })
  global.getCurrentPages = () => []

  const roots = ['pages', 'components']
  const files = []
  function walk(directory) {
    fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full)
    })
  }
  roots.forEach((directory) => walk(path.join(root, directory)))
  files.push(path.join(root, 'app.js'))
  files.forEach((file) => require(file))
  equal(definitions.length, files.length, '每个页面/组件/App 模块都应能完成顶层加载')
}

function testWxmlBindings() {
  const files = []
  function walk(directory) {
    fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.wxml')) files.push(full)
    })
  }
  ;['pages', 'components'].forEach((directory) => walk(path.join(root, directory)))

  const missing = []
  const binding = /\b(?:capture-)?(?:bind|catch)(?::?[a-z][\w-]*)="([A-Za-z_$][\w$]*)"/g
  files.forEach((wxmlFile) => {
    const jsFile = wxmlFile.replace(/\.wxml$/, '.js')
    const markup = fs.readFileSync(wxmlFile, 'utf8')
    const source = fs.existsSync(jsFile) ? fs.readFileSync(jsFile, 'utf8') : ''
    let match = null
    while ((match = binding.exec(markup))) {
      const handler = match[1]
      const declaration = new RegExp('\\b' + handler + '\\s*\\([^)]*\\)\\s*\\{')
      if (!declaration.test(source)) {
        missing.push(path.relative(root, wxmlFile) + ': ' + handler)
      }
    }
  })
  equal(missing.length, 0, '模板事件缺少处理函数:\n' + missing.join('\n'))
}

function testNavigationRoutes() {
  const configured = new Set(JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8')).pages)
  const files = []
  function walk(directory) {
    fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && /\.(?:js|wxml)$/.test(entry.name)) files.push(full)
    })
  }
  ;['pages', 'components'].forEach((directory) => walk(path.join(root, directory)))

  const missing = []
  const routePattern = /(?:url\s*:\s*|url=)["'](\/?pages\/[^"'?]+)/g
  files.forEach((file) => {
    const source = fs.readFileSync(file, 'utf8')
    let match = null
    while ((match = routePattern.exec(source))) {
      const route = match[1].replace(/^\//, '')
      if (!configured.has(route)) missing.push(path.relative(root, file) + ': ' + route)
    }
  })
  equal(missing.length, 0, '导航目标未在 app.json 注册:\n' + missing.join('\n'))
}

const tests = [
  ['内置金额算例', testBuiltInSuite],
  ['客户端/服务端计算契约', testCalculationContract],
  ['服务端订单边界', testOrderEngine],
  ['云端收银员统计口径与隐私', testCashierStatistics],
  ['成员称呼格式与客户端服务端契约', testMemberNameContract],
  ['客户端版本门禁与二维码结算协议', testClientVersionContract],
  ['本地库存与订单不变量', testStoreInvariants],
  ['静态安全边界', testStaticSecurityBoundaries],
  ['店主收款码共享与本机私有码切换', testPaymentQrSharingModes],
  ['多人抢库存失败方清空购物车', testStockRaceClearsOnlyLosingCart],
  ['多人亮码库存锁响应校验', testQrHoldValidationContract],
  ['亮码后切后台与回前台', testQrHoldBackgroundLifecycle],
  ['本机排障日志脱敏与文件导出', testDiagnosticLogExport],
  ['单人版长期统计账簿与中断检测', require('./local-report-ledger').run],
  ['本机采购草稿与报价测算', require('./procurement').run],
  ['云端每日汇总口径', require('./report-daily-engine').run],
  ['云端回填与提交后过期检测', require('./report-daily-store').run],
  ['汇总 CSV 分页与公式注入防护', require('./report-export-csv').run],
  ['报表导出点击反馈与文件分享失败重试', require('./report-export-ui').run],
  ['六人并发锁库存与取消落单模拟', require('./checkout-cloud-concurrency').run],
  ['云端同步分页与隐私', require('./sync-cloud-pull').run],
  ['商品与库存分页错位仍能合并', require('./sync-client-snap-pages').run],
  ['超过本机缓存的未收赊账云端汇总', require('./report-credit-outstanding').run],
  ['旧成员拦截与赊账加密', require('./legacy-remediation').run],
  ['清除与解散二次预检的数据代次', require('./shop-reset-epoch').run],
  ['小程序模块加载', testMiniProgramModuleLoading],
  ['WXML 事件绑定', testWxmlBindings],
  ['页面路由注册', testNavigationRoutes]
]

async function runTests() {
  let passed = 0
  for (const [name, fn] of tests) {
    try {
      await fn()
      passed++
      console.log('PASS ' + name)
    } catch (error) {
      console.error('FAIL ' + name)
      console.error(error && error.stack ? error.stack : error)
      process.exitCode = 1
      break
    }
  }
  console.log('\n' + passed + '/' + tests.length + ' test groups passed; ' + assertions + ' assertions')
}

runTests()
