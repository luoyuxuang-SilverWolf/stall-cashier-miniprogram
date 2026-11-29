// 只读报表接口。所有成员可查看收银员汇总排名，但不返回订单明细、顾客信息或 OpenID。

const cloud = require('wx-server-sdk')
const engine = require('./report-engine')
const versionGate = require('./version-gate')
const memberGuard = require('./member-guard')
const dailyStore = require('./daily-store')
const exportCsv = require('./export-csv')
const memberPermissions = require('./member-permissions')

function canViewCost(member) {
  return memberPermissions.allows(member, 'viewCost') ||
    memberPermissions.allows(member, 'manageCost')
}

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const $ = db.command.aggregate
const daily = dailyStore.create(db, _)

function existingData(result) {
  return result && result.data ? result.data : null
}

function isMissingDocument(error) {
  const message = String((error && (error.errMsg || error.message)) || '')
  return message.indexOf('document.get:fail') >= 0 && message.indexOf('does not exist') >= 0
}

async function getDocumentData(reference) {
  try {
    return existingData(await reference.get())
  } catch (error) {
    if (isMissingDocument(error)) return null
    throw error
  }
}

async function getMember(openid) {
  const direct = await getDocumentData(db.collection('members').doc(openid))
  if (direct) return Object.assign({ _id: openid }, direct)
  const legacy = await db.collection('members').where({ openid }).limit(1).get()
  return legacy.data[0] || null
}

function timeCondition(range) {
  return _.and(_.gte(range.from), _.lt(range.to))
}

async function paidStats(shopId, range) {
  const result = await db
    .collection('orders')
    .aggregate()
    .match({ shopId, status: 'paid', createdAt: timeCondition(range) })
    .sort({ createdAt: 1 })
    .group({
      _id: '$operator',
      operatorName: $.last('$operatorName'),
      turnover: $.sum($.ifNull(['$receivable', 0])),
      orderCount: $.sum(1),
      itemCount: $.sum($.ifNull(['$itemCount', 0])),
      profit: $.sum($.ifNull(['$profit', 0])),
      missingCost: $.sum(
        $.cond({
          if: $.eq([$.ifNull(['$profit', null]), null]),
          then: 1,
          else: 0
        })
      )
    })
    .end()
  return engine.aggregateRows(result)
}

async function unsettledStats(shopId, range) {
  const result = await db
    .collection('orders')
    .aggregate()
    .match({
      shopId,
      status: 'paid',
      payMethod: 'credit',
      settled: _.neq(true),
      createdAt: timeCondition(range)
    })
    .sort({ createdAt: 1 })
    .group({
      _id: '$operator',
      operatorName: $.last('$operatorName'),
      amount: $.sum($.ifNull(['$receivable', 0])),
      count: $.sum(1)
    })
    .end()
  return engine.aggregateRows(result)
}

// 账本顶部的历史未收款不受本机 1000 单缓存或统计时间段限制。
async function creditOutstanding(member, openid, scope) {
  const match = {
    shopId: member.shopId,
    status: 'paid',
    payMethod: 'credit',
    settled: _.neq(true)
  }
  if (member.role !== 'owner' || scope !== 'store') match.operator = openid
  const result = await db.collection('orders').aggregate()
    .match(match)
    .group({
      _id: null,
      amount: $.sum($.ifNull(['$receivable', 0])),
      count: $.sum(1)
    })
    .end()
  const row = engine.aggregateRows(result)[0] || {}
  return {
    amount: Math.max(0, Number(row.amount) || 0),
    count: Math.max(0, Number(row.count) || 0),
    complete: true
  }
}

async function voidedStats(shopId, range) {
  const result = await db
    .collection('orders')
    .aggregate()
    .match({ shopId, status: 'void', createdAt: timeCondition(range) })
    .sort({ createdAt: 1 })
    .group({
      _id: '$operator',
      operatorName: $.last('$operatorName'),
      amount: $.sum($.ifNull(['$receivable', 0])),
      count: $.sum(1)
    })
    .end()
  return engine.aggregateRows(result)
}

async function confirmedReceipts(shopId, range, businessEpoch) {
  const result = await db.collection('payment_events').aggregate()
    .match({ shopId, businessEpoch, createdAt: timeCondition(range) })
    .group({ _id: '$cashier', amount: $.sum($.ifNull(['$amount', 0])) })
    .end()
  return engine.aggregateRows(result)
}

async function cashierStats(member, openid, event) {
  const range = engine.normalizeRange(event, Date.now())
  const [paid, unsettled, voided, memberResult, coverage, shop] = await Promise.all([
    paidStats(member.shopId, range),
    unsettledStats(member.shopId, range),
    voidedStats(member.shopId, range),
    db.collection('members').where({ shopId: member.shopId }).limit(100).get(),
    getDocumentData(db.collection('app_config').doc('report_coverage')),
    getDocumentData(db.collection('shops').doc(member.shopId))
  ])
  const receiptsComplete = !!coverage && Number.isSafeInteger(Number(coverage.receiptsFrom)) &&
    Number(coverage.receiptsFrom) > 0 && range.from >= Number(coverage.receiptsFrom)
  const receipts = receiptsComplete
    ? await confirmedReceipts(member.shopId, range, Math.max(0, Math.round(Number(shop && shop.businessEpoch) || 0)))
    : []
  const merged = engine.mergeStats({
    paid,
    unsettled,
    voided,
    receipts,
    receiptsComplete,
    members: memberResult.data || [],
    currentOpenid: openid,
    shopId: member.shopId
  })
  if (!canViewCost(member)) {
    ;(merged.rows || []).forEach((row) => {
      row.profit = null
      row.missingCost = true
    })
    merged.totals.profit = null
    merged.totals.missingCost = true
  }
  return Object.assign(merged, {
    from: range.from,
    to: range.to,
    generatedAt: Date.now(),
    receiptsComplete,
    receiptsFrom: coverage ? Number(coverage.receiptsFrom) || null : null,
    complete: true
  })
}

// 仅返回全店成交额和当前成员本人汇总，不返回订单、顾客或其他收银员明细。
async function storeTurnover(member, openid, event) {
  const range = engine.normalizeRange(event, Date.now())
  const result = await db
    .collection('orders')
    .aggregate()
    .match({
      shopId: member.shopId,
      status: 'paid',
      createdAt: timeCondition(range)
    })
    .group({
      _id: '$operator',
      turnover: $.sum($.ifNull(['$receivable', 0])),
      orderCount: $.sum(1),
      profit: $.sum($.ifNull(['$profit', 0])),
      missingCost: $.sum(
        $.cond({
          if: $.eq([$.ifNull(['$profit', null]), null]),
          then: 1,
          else: 0
        })
      )
    })
    .end()
  const rows = engine.aggregateRows(result)
  const turnover = rows.reduce(
    (total, row) => total + Math.max(0, Math.round(Number(row && row.turnover) || 0)),
    0
  )
  const orderCount = rows.reduce(
    (total, row) => total + Math.max(0, Math.round(Number(row && row.orderCount) || 0)),
    0
  )
  const profit = rows.reduce(
    (total, row) => total + Math.round(Number(row && row.profit) || 0),
    0
  )
  const missingCost = rows.reduce(
    (total, row) => total + Math.max(0, Math.round(Number(row && row.missingCost) || 0)),
    0
  )
  const own = rows.find((row) => String((row && row._id) || '') === String(openid || '')) || {}
  const ownTurnover = Math.max(0, Math.round(Number(own.turnover) || 0))
  const ownOrderCount = Math.max(0, Math.round(Number(own.orderCount) || 0))
  return {
    from: range.from,
    to: range.to,
    turnover,
    store: {
      turnover,
      orderCount,
      avg: orderCount ? Math.round(turnover / orderCount) : 0,
      profit: canViewCost(member) ? profit : null,
      missingCost: canViewCost(member) ? missingCost : true
    },
    my: {
      turnover: ownTurnover,
      orderCount: ownOrderCount,
      avg: ownOrderCount ? Math.round(ownTurnover / ownOrderCount) : 0,
      profit: canViewCost(member) ? Math.round(Number(own.profit) || 0) : null,
      missingCost: canViewCost(member) ? Math.max(0, Math.round(Number(own.missingCost) || 0)) : true
    },
    generatedAt: Date.now(),
    complete: true
  }
}

// 只返回汇总：店长看全店，店员只看本人；不下发其他人的订单或商品明细。
async function salesBreakdown(member, openid, event) {
  const range = engine.normalizeRange(event, Date.now())
  const match = engine.salesBreakdownMatch(member, openid, timeCondition(range))
  const [paymentResult, goodsResult] = await Promise.all([
    db.collection('orders')
      .aggregate()
      .match(match)
      .group({
        _id: '$payMethod',
        amount: $.sum($.ifNull(['$receivable', 0])),
        count: $.sum(1)
      })
      .end(),
    db.collection('orders')
      .aggregate()
      .match(match)
      .unwind('$items')
      .group({
        _id: $.ifNull(['$items.goodsId', '$items.name']),
        name: $.last('$items.name'),
        qty: $.sum($.ifNull(['$items.qty', 0]))
      })
      .sort({ qty: -1 })
      .limit(5)
      .end()
  ])
  return Object.assign(
    {
      scope: member.role === 'owner' ? 'store' : 'mine',
      from: range.from,
      to: range.to,
      generatedAt: Date.now(),
      complete: true
    },
    engine.salesBreakdownRows(engine.aggregateRows(paymentResult), engine.aggregateRows(goodsResult))
  )
}

async function allByShop(collection, shopId) {
  const list = []
  let cursor = ''
  while (true) {
    const condition = { shopId }
    if (cursor) condition._id = _.gt(cursor)
    const result = await db.collection(collection).where(condition)
      .orderBy('_id', 'asc').limit(100).get()
    const page = result.data || []
    list.push(...page)
    if (page.length < 100) break
    cursor = String(page[page.length - 1]._id)
  }
  return list
}

// 当前库存由云端快照读取，不使用收银端的离线缓存。
async function inventoryOverview(member) {
  const before = await getDocumentData(db.collection('shops').doc(member.shopId))
  if (!before || before.businessResetting) throw Object.assign(new Error('摊位数据正在重置'), { code: 'DATA_RESET' })
  const [products, stocks] = await Promise.all([
    allByShop('products', member.shopId), allByShop('stock_snap', member.shopId)
  ])
  const after = await getDocumentData(db.collection('shops').doc(member.shopId))
  if (!after || after.businessResetting || Number(before.businessEpoch || 0) !== Number(after.businessEpoch || 0)) {
    throw Object.assign(new Error('经营数据已重置'), { code: 'DATA_RESET' })
  }
  const byGoods = Object.create(null)
  stocks.forEach((row) => {
    const id = String(row.goodsId || row.resourceId || '').trim()
    if (id) byGoods[id] = row
  })
  const now = Date.now()
  const total = { trackedSku: 0, untrackedSku: 0, onHand: 0, reserved: 0,
    available: 0, knownValue: 0, missingCostSku: 0, lowStockSku: 0, outOfStockSku: 0 }
  const items = []
  products.forEach((product) => {
    if (product.deleted === true) return
    if (product.stockEnabled === false) { total.untrackedSku++; return }
    total.trackedSku++
    const id = String(product.resourceId || '')
    const snap = byGoods[id] || {}
    const onHand = Math.max(0, Math.round(Number(snap.qty) || 0))
    let reserved = 0
    const reservations = snap.reservations && typeof snap.reservations === 'object' ? snap.reservations : {}
    Object.keys(reservations).forEach((key) => {
      const reservation = reservations[key]
      if (reservation && Number(reservation.expiresAt) > now) {
        reserved += Math.max(0, Math.round(Number(reservation.qty) || 0))
      }
    })
    const available = Math.max(0, onHand - reserved)
    const known = snap.costKnown === true || (!snap._id && product.hasCost === true)
    total.onHand += onHand; total.reserved += reserved; total.available += available
    if (onHand > 0 && !known) total.missingCostSku++
    else if (known) total.knownValue += Math.max(0, Math.round(Number(snap.value) || 0))
    if (available <= 0) total.outOfStockSku++
    else if (Number(product.lowStock) > 0 && available <= Number(product.lowStock)) total.lowStockSku++
    items.push({ id, name: String(product.name || '').slice(0, 40),
      categoryId: String(product.categoryId || 'cat_default'),
      onHand, reserved, available, known, value: known ? Math.max(0, Math.round(Number(snap.value) || 0)) : null })
  })
  if (!canViewCost(member)) {
    total.knownValue = null
    total.missingCostSku = null
  }
  return { complete: true, generatedAt: now, totals: total,
    items: member.role === 'owner' ? items : [],
    itemsComplete: member.role === 'owner' }
}

exports.main = async (event) => {
  event = event || {}
  const { OPENID } = cloud.getWXContext()
  try {
    await versionGate.assertClientVersion(db, event)
    const member = await getMember(OPENID)
    if (!member) return { ok: false, error: 'NO_SHOP', message: '还没绑定摊位' }
    await memberGuard.assertAllowed(db, member)
    const action = event.action || ''
    if (action === 'cashierStats') {
      return { ok: true, data: await cashierStats(member, OPENID, event) }
    }
    if (action === 'creditOutstanding') {
      return { ok: true, data: await creditOutstanding(member, OPENID, event.scope) }
    }
    if (action === 'turnover') {
      return { ok: true, data: await storeTurnover(member, OPENID, event) }
    }
    if (action === 'salesBreakdown') {
      return { ok: true, data: await salesBreakdown(member, OPENID, event) }
    }
    if (action === 'analytics') {
      const coverage = await getDocumentData(db.collection('app_config').doc('report_coverage'))
      return { ok: true, data: await daily.range(member, OPENID, event.from, event.to, coverage,
        event.compact === true) }
    }
    if (action === 'dailyBackfill') {
      return { ok: true, data: await daily.backfillDay(member, String(event.day || '')) }
    }
    if (action === 'inventoryOverview') {
      return { ok: true, data: await inventoryOverview(member) }
    }
    if (action === 'exportSummary') {
      if (member.role !== 'owner') {
        return { ok: false, error: 'FORBIDDEN', message: '只有店长可以导出经营报表' }
      }
      const section = String(event.section || '')
      if (!['overview', 'trend', 'products', 'categories', 'inventory'].includes(section)) {
        return { ok: false, error: 'BAD_SECTION', message: '未知导出报表' }
      }
      const coverage = await getDocumentData(db.collection('app_config').doc('report_coverage'))
      const report = await daily.range(member, OPENID, event.from, event.to, coverage, false)
      if (!report.complete) return { ok: false, error: 'REPORT_INCOMPLETE',
        message: '所选日期的统计尚未补齐，不能导出完整报表', detail: report.missingDays }
      if (event.revision && event.revision !== report.revision) {
        return { ok: false, error: 'REPORT_CHANGED', message: '导出期间经营数据变化，请重新导出' }
      }
      if (section === 'inventory' && !report.inventoryComplete) {
        return { ok: false, error: 'REPORT_INCOMPLETE', message: '历史库存流水不完整，不能导出完整库存报表' }
      }
      const inventory = section === 'inventory' ? await inventoryOverview(member) : null
      return { ok: true, data: Object.assign({ section, revision: report.revision },
        exportCsv.build(section, report, inventory, event.offset, 100)) }
    }
    return { ok: false, error: 'BAD_ACTION', message: '未知报表操作' }
  } catch (error) {
    if (error && error.code) {
      return { ok: false, error: error.code, message: error.message, detail: error.detail }
    }
    console.error('[report] failed action=' +
      String(event.action || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 32), error)
    return { ok: false, error: 'SERVER', message: '报表服务暂时不可用' }
  }
}
