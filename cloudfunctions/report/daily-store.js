const engine = require('./daily-engine')
const reportEngine = require('./report-engine')
const crypto = require('crypto')
const memberPermissions = require('./member-permissions')
const PAGE = 100
const PHASES = [
  { collection: 'orders', field: 'createdAt', apply: engine.addOrder },
  { collection: 'orders', field: 'voidedAt', apply: engine.addVoid, extra: { status: 'void' } },
  { collection: 'payment_events', field: 'createdAt', apply: engine.addPayment },
  { collection: 'stock_outbox', field: 'createdAt', apply: engine.addMovement }
]
function fail(code, message) { const error = new Error(message); error.code = code; return error }
function docId(shopId, epoch, day) { return shopId + '__report__' + epoch + '__' + day }
function validDay(day) { return /^\d{4}-\d{2}-\d{2}$/.test(day) && engine.dayKey(engine.dayStart(day)) === day }
function epochOf(shop) { return Math.max(0, Math.round(Number(shop && shop.businessEpoch) || 0)) }
function rows(result) { return result && (result.list || result.data) || [] }
function unreadableStoredReport(error) {
  return /collection\.get:fail.*(?:Unexpected token|JSON)/i
    .test(String(error && (error.errMsg || error.message) || ''))
}
function storedDayData(record) {
  if (record && typeof record.dataJson === 'string') return JSON.parse(record.dataJson)
  return record && record.data
}
function condition(_, shopId, field, from, to, cursor, extra) {
  const base = Object.assign({ shopId }, extra || {})
  if (!cursor) return Object.assign(base, { [field]: _.and(_.gte(from), _.lt(to)) })
  return _.or([
    Object.assign({}, base, { [field]: _.and(_.gt(cursor.at), _.lt(to)) }),
    Object.assign({}, base, { [field]: cursor.at, _id: _.gt(cursor.id) })
  ])
}
function create(db, _) {
  async function changeCount(shopId, day) {
    const result = await db.collection('report_changes').where({ shopId, day }).count()
    return Math.max(0, Math.round(Number(result && result.total) || 0))
  }
  async function backfillDay(member, day) {
    // 店员只能请求服务端按原始记录重建；不能提交或改写统计内容。
    if (!validDay(day) || engine.dayStart(day) > Date.now()) throw fail('BAD_DAY', '统计日期不正确')
    const shopResult = await db.collection('shops').doc(member.shopId).get()
    const shop = shopResult && shopResult.data
    if (!shop || shop.businessResetting) throw fail('DATA_RESET', '摊位数据正在重置')
    const epoch = epochOf(shop)
    const id = docId(member.shopId, epoch, day)
    const observedChanges = await changeCount(member.shopId, day)
    const leaseId = crypto.randomBytes(12).toString('hex')
    const task = await db.runTransaction(async (transaction) => {
      const ref = transaction.collection('report_backfill').doc(id)
      let current
      try { current = (await ref.get()).data } catch (error) {
        if (unreadableStoredReport(error)) {
          // 旧版派生任务可能无法解析；原始订单不受影响。
          await ref.remove()
        } else if (!String(error.errMsg || error.message || '').includes('does not exist')) {
          throw error
        }
      }
      if (current && Number(current.leaseUntil) > Date.now()) return null
      let next = current && current.businessEpoch === epoch &&
        current.changeCount === observedChanges &&
        Number.isSafeInteger(current.phase) && typeof current.dataJson === 'string'
        ? Object.assign({}, current, { data: JSON.parse(current.dataJson) }) : null
      if (!next) next = { shopId: member.shopId, businessEpoch: epoch, day,
        phase: 0, cursor: null, startedAt: Date.now(),
        changeCount: observedChanges, data: engine.emptyDay(day) }
      next.leaseId = leaseId
      next.leaseUntil = Date.now() + 15000
      const saved = Object.assign({}, next, { dataJson: JSON.stringify(next.data) })
      delete saved.data
      await ref.set({ data: saved })
      return next
    })
    if (!task) return { day, done: false, busy: true }
    if (task.businessEpoch !== epoch) throw fail('DATA_RESET', '经营数据代次已变化')
    const from = engine.dayStart(day)
    const to = from + engine.DAY
    let processed = 0
    // 一次调用最多处理四页；空阶段直接越过，不需要客户机为每个空集合再请求一次。
    for (let step = 0; step < 4 && task.phase < PHASES.length; step++) {
      const phase = PHASES[task.phase]
      const pageResult = await db.collection(phase.collection)
        .where(condition(_, member.shopId, phase.field, from, to, task.cursor, phase.extra))
        .orderBy(phase.field, 'asc').orderBy('_id', 'asc').limit(PAGE).get()
      const page = pageResult.data || []
      processed += page.length
      page.forEach((row) => phase.apply(task.data, row))
      if (page.length === PAGE) {
        const last = page[page.length - 1]
        task.cursor = { at: Number(last[phase.field]), id: String(last._id) }
      } else { task.phase++; task.cursor = null }
    }
    if (task.phase < PHASES.length) {
      const saved = Object.assign({}, task, { dataJson: JSON.stringify(task.data) })
      delete saved.data
      saved.leaseId = ''
      saved.leaseUntil = 0
      await db.runTransaction(async (transaction) => {
        const ref = transaction.collection('report_backfill').doc(id)
        const current = (await ref.get()).data
        if (!current || current.leaseId !== leaseId) throw fail('BACKFILL_BUSY', '统计任务已由其他请求接管')
        await ref.set({ data: saved })
      })
      return { day, done: false, phase: task.phase, processed }
    }
    const latestChangeCount = await changeCount(member.shopId, day)
    if (latestChangeCount !== task.changeCount) {
      await db.runTransaction(async (transaction) => {
        const ref = transaction.collection('report_backfill').doc(id)
        const current = (await ref.get()).data
        if (current && current.leaseId === leaseId) await ref.remove()
      })
      return { day, done: false, restarted: true, message: '回填期间有经营变更，已重新开始' }
    }
    // 再检查经营代次；清空与解散不能让旧任务写回新摊位。
    const latest = (await db.collection('shops').doc(member.shopId).get()).data
    if (!latest || latest.businessResetting || epochOf(latest) !== epoch) throw fail('DATA_RESET', '经营数据已重置')
    // 最终校验后才提交的订单也会增加变更数量，读取报表时仍能判为过期。
    const builtAt = task.startedAt
    await db.runTransaction(async (transaction) => {
      const ref = transaction.collection('report_backfill').doc(id)
      const current = (await ref.get()).data
      if (!current || current.leaseId !== leaseId) throw fail('BACKFILL_BUSY', '统计任务已由其他请求接管')
      const latestShop = (await transaction.collection('shops').doc(member.shopId).get()).data
      if (!latestShop || latestShop.businessResetting || epochOf(latestShop) !== epoch) {
        throw fail('DATA_RESET', '经营数据已重置')
      }
      await transaction.collection('report_days').doc(id).set({ data: {
        shopId: member.shopId, businessEpoch: epoch, day, builtAt,
        changeCount: latestChangeCount,
        dataJson: JSON.stringify(task.data), complete: true
      } })
      await ref.remove()
    })
    return { day, done: true, builtAt }
  }

  async function range(member, openid, from, to, coverage, compact) {
    from = Number(from); to = Number(to)
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
        to <= from || to - from > 366 * engine.DAY ||
        engine.dayStart(engine.dayKey(from)) !== from ||
        engine.dayStart(engine.dayKey(to)) !== to || to > engine.dayStart(engine.dayKey(Date.now())) + engine.DAY) {
      throw fail('BAD_RANGE', '请按北京时间自然日选择，最多 366 天')
    }
    const shop = (await db.collection('shops').doc(member.shopId).get()).data
    if (!shop || shop.businessResetting) throw fail('DATA_RESET', '摊位数据正在重置')
    const epoch = epochOf(shop)
    const first = engine.dayKey(from)
    const last = engine.dayKey(to - 1)
    const byDay = Object.create(null)
    let cursor = ''
    try {
      while (true) {
        const query = { shopId: member.shopId, businessEpoch: epoch,
          day: _.and(_.gte(first), _.lte(last)) }
        if (cursor) query._id = _.gt(cursor)
        const result = await db.collection('report_days').where(query)
          .orderBy('_id', 'asc').limit(PAGE).get()
        const page = result.data || []
        page.forEach((doc) => { byDay[doc.day] = doc })
        if (page.length < PAGE) break
        cursor = String(page[page.length - 1]._id)
      }
    } catch (error) {
      if (!unreadableStoredReport(error)) throw error
      // 无法读取的旧版日报无法逐条判定，交由后台按原始记录重建。
      const missingDays = []
      for (let at = from; at < to; at += engine.DAY) missingDays.push(engine.dayKey(at))
      return { complete: false, missingDays, from, to,
        reason: '旧版统计缓存无法读取，请重新补齐所选日期',
        scope: member.role === 'owner' ? 'store' : 'mine' }
    }
    const allDays = []
    for (let at = from; at < to; at += engine.DAY) allDays.push(engine.dayKey(at))
    const $ = db.command.aggregate
    const changes = await db.collection('report_changes').aggregate()
      .match({ shopId: member.shopId, day: _.and(_.gte(first), _.lte(last)) })
      .group({ _id: '$day', count: $.sum(1) }).end()
    const changeCounts = Object.create(null)
    rows(changes).forEach((row) => { changeCounts[row._id] = Number(row.count) || 0 })
    const missingDays = allDays.filter((day) => !byDay[day] || !byDay[day].complete ||
      !Number.isSafeInteger(byDay[day].changeCount) ||
      byDay[day].changeCount !== (changeCounts[day] || 0) ||
      !(typeof byDay[day].dataJson === 'string' || byDay[day].data))
    if (missingDays.length) return { complete: false, missingDays, from, to, scope: member.role === 'owner' ? 'store' : 'mine' }
    const days = allDays.map((day) => storedDayData(byDay[day]))
    const revision = crypto.createHash('sha256').update(allDays.map((day) =>
      day + ':' + byDay[day].builtAt).join('|')).digest('hex')
    const merged = engine.mergeDays(days)
    const own = merged.cashiers[openid] || engine.emptySummary()
    const memberResult = compact ? { data: [] } :
      await db.collection('members').where({ shopId: member.shopId }).limit(100).get()
    const memberMap = Object.create(null)
    ;(memberResult.data || []).forEach((row) => {
      const id = String(row.openid || row._id || '')
      if (id) memberMap[id] = row
    })
    const receiptsComplete = !!coverage && Number(coverage.receiptsFrom) > 0 &&
      from >= Number(coverage.receiptsFrom)
    const inventoryComplete = !!coverage && Number(coverage.inventoryFrom) > 0 &&
      from >= Number(coverage.inventoryFrom)
    const canViewCost = memberPermissions.allows(member, 'viewCost') ||
      memberPermissions.allows(member, 'manageCost')
    const canViewMovements = memberPermissions.allows(member, 'viewMovements')
    function publicRow(row) {
      if (canViewCost) return row
      const safe = Object.assign({}, row)
      delete safe.cost
      delete safe.profit
      delete safe.value
      if (Object.prototype.hasOwnProperty.call(safe, 'amount') &&
          Object.prototype.hasOwnProperty.call(safe, 'type')) safe.amount = null
      safe.missingCost = true
      return safe
    }
    function publicSummary(summary, detail) {
      const base = { turnover: summary.turnover, original: summary.original,
        discount: summary.discount, roundOff: summary.roundOff,
        orderCount: summary.orderCount, itemCount: summary.itemCount,
        cost: !canViewCost || summary.missingCost ? null : summary.cost,
        profit: !canViewCost || summary.missingCost ? null : summary.turnover - summary.cost,
        missingCost: !canViewCost || summary.missingCost,
        receipts: receiptsComplete ? summary.receipts : null,
        voidCount: summary.voidCount, voidAmount: summary.voidAmount }
      if (detail) Object.assign(base, { pays: Object.keys(summary.pays).map((key) =>
        Object.assign({ key }, summary.pays[key])),
        goods: Object.values(summary.goods).map(publicRow),
        categories: Object.values(summary.categories).map(publicRow),
        movements: canViewMovements ? Object.keys(summary.movements).map((type) =>
          publicRow(Object.assign({ type }, summary.movements[type]))) : [] })
      return base
    }
    function storeSummary(summary) {
      if (member.role === 'owner') return publicSummary(summary, !compact)
      return { turnover: summary.turnover, orderCount: summary.orderCount }
    }
    const cashierIds = new Set(Object.keys(memberMap).concat(Object.keys(merged.cashiers)))
    const cashiers = Array.from(cashierIds).map((id) => {
      const summary = merged.cashiers[id] || engine.emptySummary()
      const active = memberMap[id]
      return { id: reportEngine.safeId(member.shopId, id),
        name: String((active && active.nick) || summary.name || '已离店收银员').slice(0, 20),
        role: active && active.role === 'owner' ? 'owner' : 'staff',
        departed: !active, isMe: id === openid,
        turnover: summary.turnover, received: receiptsComplete ? summary.receipts : null,
        orderCount: summary.orderCount, itemCount: summary.itemCount,
        avg: summary.orderCount ? Math.round(summary.turnover / summary.orderCount) : 0,
        profit: !canViewCost || summary.missingCost ? null : summary.turnover - summary.cost,
        missingCost: !canViewCost || summary.missingCost, voidCount: summary.voidCount,
        voidAmount: summary.voidAmount }
    })
    return { complete: true, from, to, generatedAt: Date.now(), revision, receiptsComplete,
      inventoryComplete,
      coverage: { receiptsFrom: coverage && Number(coverage.receiptsFrom) || null,
        inventoryFrom: coverage && Number(coverage.inventoryFrom) || null },
      scope: member.role === 'owner' ? 'store' : 'mine',
      store: storeSummary(merged.store),
      my: publicSummary(own, !compact),
      cashiers: compact ? [] : cashiers,
      days: compact ? [] : days.map((day) => ({ day: day.day,
        store: member.role === 'owner' ? publicSummary(day.store, false) :
          { turnover: day.store.turnover, orderCount: day.store.orderCount },
        my: publicSummary(day.cashiers[openid] || engine.emptySummary(), false) })) }
  }
  return { backfillDay, range }
}
module.exports = { create, validDay, docId }
