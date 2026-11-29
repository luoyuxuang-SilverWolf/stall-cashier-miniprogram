// 多人版权威写入口：结算 / 撤单 / 结清 / 入库 / 盘点 / 库存成本重估。
// 库存和订单不接受客户端直接覆盖；涉及库存的动作全部在事务内完成。

const cloud = require('wx-server-sdk')
const memberPermissions = require('./member-permissions')
const crypto = require('crypto')
const calc = require('./calc')
const engine = require('./order-engine')
const diagnosticContract = require('./diagnostic-contract')
const versionGate = require('./version-gate')
const memberGuard = require('./member-guard')
const creditCrypto = require('./credit-crypto')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const HOLD_TTL_MS = 5 * 60 * 1000
const RESERVATION_PROTOCOL_VERSION = 3
const TRANSACTION_RETRY_LIMIT = 3
const HOLD_MAINTENANCE_VERSION = 1
const HOLD_MAINTENANCE_BATCH = 10
const HOLD_MAINTENANCE_ROUNDS = 3
const HOLD_MAINTENANCE_LEASE_MS = 60 * 1000
const HOLD_TOMBSTONE_TTL_MS = 30 * 60 * 1000
const HOLD_EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000
const HEALTH_ORDER_QUERY_SAMPLE = 50
const HEALTH_TRACKED_ORDER_SAMPLE = 20

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isTransactionConflict(error) {
  const message = String((error && (error.errMsg || error.message)) || '')
  return (
    Number(error && error.errCode) === -501001 ||
    message.indexOf('TransactionConflict') >= 0 ||
    message.indexOf('DATABASE_TRANSACTION_CONFLICT') >= 0
  )
}

function audit(event, details) {
  const payload = Object.assign(
    {
      event,
      at: Date.now(),
      protocolVersion: RESERVATION_PROTOCOL_VERSION
    },
    details || {}
  )
  if (payload.operator) {
    payload.operatorKey = crypto
      .createHash('sha256')
      .update(String(payload.operator))
      .digest('hex')
      .slice(0, 12)
    delete payload.operator
  }
  console.info('[checkout-audit] ' + JSON.stringify(payload))
}

async function runTransaction(work, label) {
  let lastError = null
  for (let attempt = 1; attempt <= TRANSACTION_RETRY_LIMIT; attempt++) {
    try {
      return await db.runTransaction(work)
    } catch (error) {
      lastError = error
      if (!isTransactionConflict(error)) throw error
      audit('transaction_conflict', { label: label || 'unknown', attempt })
      if (attempt >= TRANSACTION_RETRY_LIMIT) break
      await sleep(25 * attempt + Math.floor(Math.random() * 35))
    }
  }
  throw lastError
}

function protocolOf(event) {
  return Math.max(0, Math.round(Number(event && event.reservationProtocolVersion) || 0))
}

function validOperationId(value) {
  return engine.validResourceId(String(value || '').trim())
}

function stockId(shopId, goodsId) {
  return shopId + '__' + goodsId
}

function scopedResourceId(shopId, resourceId) {
  return shopId + '__' + resourceId
}

function orderDocumentId(shopId, orderId) {
  return scopedResourceId(shopId, orderId)
}

function paymentEventId(shopId, orderId, revision) {
  return shopId + '__payment__' + orderId + '__' + revision
}

function reportDayKey(timestamp) {
  return new Date(Number(timestamp) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

async function writeReportChange(transaction, shopId, kind, businessId, day, now) {
  await transaction.collection('report_changes')
    .doc(shopId + '__change__' + kind + '__' + businessId + '__' + day)
    .set({ data: { shopId, day, kind, changedAt: now } })
}

async function writePaymentEvent(transaction, shopId, orderId, revision, order, amount, type, now, openid, businessEpoch) {
  if (!amount) return
  await transaction.collection('payment_events').doc(paymentEventId(shopId, orderId, revision)).set({
    data: {
      shopId,
      businessEpoch: epochOf(businessEpoch),
      orderId,
      revision,
      type,
      amount: Math.round(amount),
      payMethod: order.payMethod,
      cashier: order.operator || openid,
      day: reportDayKey(now),
      createdAt: now
    }
  })
  await writeReportChange(transaction, shopId, 'payment', orderId + '__' + revision, reportDayKey(now), now)
}

function clientOrderIdOf(order, shopId) {
  const stored = String((order && order.clientOrderId) || '').trim()
  if (validOperationId(stored)) return stored
  const documentId = String((order && order._id) || '')
  const prefix = String(shopId || '') + '__'
  const derived = documentId.indexOf(prefix) === 0 ? documentId.slice(prefix.length) : ''
  return validOperationId(derived) ? derived : ''
}

function outboxId(shopId, action, businessId) {
  return shopId + '__' + action + '__' + businessId
}

function inventoryOperationId(event) {
  const id = String(event.clientOperationId || '').trim()
  if (!validOperationId(id)) {
    throw engine.fail('NO_OPERATION_ID', '缺少有效的库存操作号')
  }
  return id
}

function inventoryRequestHash(action, operationId, payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ action, operationId, payload }))
    .digest('hex')
}

async function getMember(openid) {
  const direct = await getDocumentData(db.collection('members').doc(openid))
  if (direct) return Object.assign({ _id: openid }, direct)
  const result = await db.collection('members').where({ openid }).limit(1).get()
  return result.data[0] || null
}

function requireOwner(member) {
  if (!member || member.role !== 'owner') {
    throw engine.fail('FORBIDDEN', '只有店长可以执行这个操作')
  }
}

function requirePermission(member, key, message) {
  if (!memberPermissions.allows(member, key)) throw engine.fail('FORBIDDEN', message)
}

function assertProduct(product, shopId, goodsId) {
  if (!product || product.shopId !== shopId || product.deleted === true) {
    throw engine.fail('NO_GOODS', '商品不存在或不属于这个摊位', { goodsId })
  }
}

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

function epochOf(value) {
  return Math.max(0, Math.round(Number(value) || 0))
}

async function assertBusinessReady(transaction, shopId, event) {
  const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
  if (!shop) throw engine.fail('NO_SHOP', '摊位不存在')
  const businessEpoch = epochOf(shop.businessEpoch)
  if (shop.businessResetting === true) {
    throw engine.fail('DATA_RESETTING', '店长正在清除经营数据，请稍后刷新')
  }
  // 取消旧库存锁只会释放待付款记录；数据代次变化后仍允许取消，避免清除被活跃收款永久卡住。
  if (
    epochOf(event && event.businessEpoch) !== businessEpoch &&
    String((event && event.action) || '') !== 'cancelHold'
  ) {
    throw engine.fail('DATA_RESET', '经营数据已经重置，请先下拉刷新', { businessEpoch })
  }
  return shop
}

function buildStockDoc(shopId, goodsId, qty, value, costKnown, now, reservations) {
  return {
    shopId,
    goodsId,
    qty: calc.roundQty(qty),
    value: Math.max(0, Math.round(value)),
    costKnown: !!costKnown,
    reservations: reservations || {},
    updatedAt: now
  }
}

async function writeOutbox(
  transaction,
  action,
  businessId,
  shopId,
  openid,
  operatorName,
  events,
  now,
  meta
) {
  if (!events.length) return
  const data = {
    action,
    businessId,
    shopId,
    operator: openid,
    operatorName: String(operatorName || '').slice(0, 20),
    events,
    createdAt: now,
    processed: false
  }
  if (meta && meta.requestHash) data.requestHash = meta.requestHash
  if (meta && meta.result) data.result = meta.result
  await transaction
    .collection('stock_outbox')
    .doc(outboxId(shopId, action, businessId))
    .set({ data })
  await writeReportChange(transaction, shopId, 'stock_' + action, businessId, reportDayKey(now), now)
}

async function inventoryReplay(transaction, shopId, action, operationId, requestHash) {
  const existing = await getDocumentData(
    transaction.collection('stock_outbox').doc(outboxId(shopId, action, operationId))
  )
  if (!existing) return null
  if (!existing.requestHash || existing.requestHash !== requestHash) {
    throw engine.fail('IDEMPOTENCY_CONFLICT', '库存操作号已被另一笔不同操作使用')
  }
  return Object.assign({ duplicated: true }, existing.result || {})
}

/* ------------------------------ 结算 ------------------------------ */

async function doCreate(shopId, member, openid, event, reserveOnly) {
  const orderId = String(event.clientOrderId || '').trim()
  if (!validOperationId(orderId)) {
    return { ok: false, error: 'NO_ID', message: '缺少有效订单号' }
  }

  const intents = engine.normalizeIntentItems(event.items)
  const options = engine.normalizeOptions(event)
  const creditSecure = options.payMethod === 'credit'
    ? creditCrypto.encrypt(options.creditName, options.creditPhone) : ''
  const groups = engine.groupByGoods(intents)
  const hash = engine.requestHash(orderId, intents, options)
  const reservationProtocolVersion = reserveOnly ? protocolOf(event) : 0
  const strictReservation = reserveOnly && reservationProtocolVersion >= RESERVATION_PROTOCOL_VERSION
  const attemptId = String(event.attemptId || '').trim()
  if (strictReservation && !validOperationId(attemptId)) {
    throw engine.fail('BAD_ATTEMPT', '缺少有效的亮码尝试号')
  }
  if (
    strictReservation &&
    options.payMethod !== 'wechat' &&
    options.payMethod !== 'alipay'
  ) {
    throw engine.fail('BAD_PAY_METHOD', '只有微信或支付宝亮码收款可以锁定库存')
  }
  const holdToken = strictReservation ? crypto.randomBytes(24).toString('hex') : ''
  const holdExpiresAt = reserveOnly ? Date.now() + HOLD_TTL_MS : null
  // 分类只影响历史展示；一次性在事务外读取，避免最多 30 种商品时逐个查分类冲破事务操作上限。
  const categoryNames = Object.create(null)
  const categoryPage = await db.collection('categories').where({ shopId }).limit(1000).get()
  ;((categoryPage && categoryPage.data) || []).forEach((category) => {
    if (category.deleted === true) return
    const id = String(category.id || String(category._id || '').slice(shopId.length + 2))
    if (id) categoryNames[id] = String(category.name || '').slice(0, 40)
  })

  const order = await runTransaction(async (transaction) => {
    const shop = await assertBusinessReady(transaction, shopId, event)
    // 幂等检查必须在事务内。事务冲突自动重试时也会重新执行这里。
    const existing = await getDocumentData(
      transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    )
    if (existing) {
      if (existing.shopId !== shopId) {
        throw engine.fail('IDEMPOTENCY_CONFLICT', '订单号已被占用')
      }
      if (!existing.requestHash || existing.requestHash !== hash) {
        throw engine.fail('IDEMPOTENCY_CONFLICT', '订单号已被另一笔不同的订单使用')
      }
      if (existing.operator && existing.operator !== openid) {
        throw engine.fail('FORBIDDEN', '订单不属于当前收银员')
      }
      if (existing.status === 'pending_payment') {
        if (reserveOnly && Number(existing.holdExpiresAt) > Date.now()) {
          if (
            strictReservation &&
            (Number(existing.reservationProtocolVersion) < RESERVATION_PROTOCOL_VERSION ||
              existing.attemptId !== attemptId ||
              !existing.holdToken)
          ) {
            throw engine.fail('IDEMPOTENCY_CONFLICT', '亮码尝试号与已有库存锁不一致')
          }
          return Object.assign({ id: orderId, duplicated: true }, existing)
        }
        throw engine.fail('HOLD_EXPIRED', '库存锁定已失效，请重新确认收款')
      }
      if (reserveOnly) {
        throw engine.fail(
          existing.status === 'paid' ? 'ALREADY_PAID' : 'HOLD_EXPIRED',
          existing.status === 'paid' ? '这笔订单已经完成，不能再次亮码' : '库存锁定已失效'
        )
      }
      return Object.assign({ id: orderId, duplicated: true }, existing)
    }

    const groupInfo = Object.create(null)

    // 每个唯一商品只读一次商品和库存，避免同商品多行少扣库存。
    for (const group of groups) {
      const product = await getDocumentData(
        transaction.collection('products').doc(scopedResourceId(shopId, group.goodsId))
      )
      assertProduct(product, shopId, group.goodsId)
      if (product.onShelf === false || product.status === 0) {
        throw engine.fail('NOT_SELLABLE', (product.name || '商品') + ' 已下架', {
          goodsId: group.goodsId
        })
      }

      const sid = stockId(shopId, group.goodsId)
      const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
      const qtyNow = stock ? calc.roundQty(stock.qty) : 0
      const valueNow = stock ? Math.max(0, Math.round(Number(stock.value) || 0)) : 0
      const reservations = engine.activeReservations(stock, Date.now())
      const reserved = engine.reservationTotals(reservations)
      const availableQty = Math.max(0, calc.roundQty(qtyNow - reserved.qty))
      const availableValue = Math.max(0, valueNow - reserved.value)
      const costKnown =
        stock && stock.costKnown !== undefined ? !!stock.costKnown : product.hasCost === true

      if (product.stockEnabled !== false && availableQty < group.qty) {
        throw engine.fail('SHORT', '库存不够', {
          goodsId: group.goodsId,
          name: product.name || '',
          remain: availableQty,
          want: group.qty
        })
      }

      groupInfo[group.goodsId] = {
        group,
        product,
        sid,
        qtyNow,
        valueNow,
        availableQty,
        availableValue,
        reservations,
        costKnown
      }
    }

    const serverItems = intents.map((intent) => {
      const info = groupInfo[intent.goodsId]
      const basePrice = Math.max(0, Math.round(Number(info.product.price) || 0))
      const categoryId = String(info.product.categoryId || 'cat_default')
      return {
        goodsId: intent.goodsId,
        name: String(info.product.name || '').slice(0, 40),
        unit: String(info.product.unit || '件').slice(0, 10),
        categoryId,
        categoryName: categoryNames[categoryId] || '历史分类未知',
        qty: intent.qty,
        basePrice,
        price: intent.price,
        priceOverridden: intent.price !== basePrice,
        discountType: intent.discountType,
        discountValue: intent.discountValue
      }
    })

    const calculated = calc.calcOrder({
      items: serverItems,
      orderDiscountType: options.orderDiscountType,
      orderDiscountValue: options.orderDiscountValue,
      roundOffRule: options.roundOffRule,
      roundOffValue: options.roundOffValue
    })
    if (!calculated.ok) throw engine.fail('BAD_AMOUNT', '订单金额计算失败')
    engine.verifyClientSummary(event, calculated)

    let costTotal = 0
    let missingCost = false
    const stockEvents = []

    for (const group of groups) {
      const info = groupInfo[group.goodsId]
      const tracked = info.product.stockEnabled !== false
      let inventoryDeduction = 0
      let reportCost = 0

      if (tracked) {
        inventoryDeduction = engine.proportionalCost(
          info.availableValue,
          info.availableQty,
          group.qty
        )
      }

      if (tracked && !info.costKnown) {
        missingCost = true
        reportCost = null
      } else if (tracked) {
        reportCost = inventoryDeduction
      } else if (info.product.hasCost === true) {
        const fallback = Math.max(0, Math.round(Number(info.product.cost) || 0))
        reportCost = Math.round(fallback * group.qty)
      } else {
        missingCost = true
        reportCost = null
      }

      const allocations =
        reportCost === null
          ? null
          : engine.allocateGroupCost(reportCost, group.indexes, calculated.items)
      const inventoryAllocations = engine.allocateGroupCost(
        tracked ? inventoryDeduction : 0,
        group.indexes,
        calculated.items
      )

      group.indexes.forEach((index, allocationIndex) => {
        const line = calculated.items[index]
        const lineCost = allocations === null ? null : allocations[allocationIndex]
        line.unitCost = lineCost === null ? null : Math.round(lineCost / line.qty)
        line.lineCost = lineCost
        line.inventoryCost = tracked ? inventoryAllocations[allocationIndex] : 0
        line.inventoryCostKnown = tracked ? info.costKnown : info.product.hasCost === true
        line.lineProfit = lineCost === null ? null : line.paid - lineCost
        line.stockTracked = tracked
        line.deductedQty = tracked ? line.qty : 0
        if (lineCost !== null) costTotal += lineCost
      })

      if (tracked) {
        const reservations = Object.assign(Object.create(null), info.reservations)
        if (reserveOnly) {
          reservations[orderId] = {
            qty: group.qty,
            value: inventoryDeduction,
            expiresAt: holdExpiresAt,
            operator: openid,
            requestHash: hash,
            reservationProtocolVersion,
            attemptId: strictReservation ? attemptId : '',
            holdToken: strictReservation ? holdToken : '',
            displayPermit: ''
          }
        }
        const nextQty = reserveOnly ? info.qtyNow : calc.roundQty(info.qtyNow - group.qty)
        const nextValue = reserveOnly
          ? info.valueNow
          : nextQty === 0
          ? 0
          : Math.max(0, info.valueNow - inventoryDeduction)
        const now = Date.now()
        await transaction
          .collection('stock_snap')
          .doc(info.sid)
          .set({
            data: buildStockDoc(
              shopId,
              group.goodsId,
              nextQty,
              nextValue,
              info.costKnown,
              now,
              reservations
            )
          })

        if (!reserveOnly) {
          stockEvents.push({
            goodsId: group.goodsId,
            name: info.product.name || '',
            categoryId: info.product.categoryId || 'cat_default',
            categoryName: categoryNames[info.product.categoryId || 'cat_default'] || '历史分类未知',
            type: 'sale',
            qtyDelta: -group.qty,
            valueDelta: -inventoryDeduction,
            beforeQty: info.qtyNow,
            afterQty: nextQty,
            beforeValue: info.valueNow,
            afterValue: nextValue
          })
        }
      }
    }

    const now = Date.now()
    let paidAmount = calculated.receivable
    let changeAmount = null
    if (options.payMethod === 'cash') {
      paidAmount = engine.normalizeMoney(
        event.paidAmount == null ? calculated.receivable : event.paidAmount,
        'BAD_PAID',
        '实收金额不正确',
        99999999
      )
      if (paidAmount < calculated.receivable) {
        throw engine.fail('BAD_PAID', '实收金额不能少于应收金额')
      }
      changeAmount = paidAmount - calculated.receivable
    } else if (options.payMethod === 'credit' || options.payMethod === 'gift') {
      paidAmount = 0
    }

    const items = calculated.items.map((item) => ({
      goodsId: item.goodsId,
      name: item.name,
      unit: item.unit,
      categoryId: item.categoryId,
      categoryName: item.categoryName,
      qty: item.qty,
      basePrice: item.basePrice,
      price: item.price,
      priceOverridden: !!item.priceOverridden,
      discountType: item.discountType,
      discountValue: item.discountValue,
      lineOriginal: item.original,
      lineSubtotal: item.subtotal,
      lineDiscount: item.lineDiscount,
      linePaid: item.paid,
      unitCost: item.unitCost,
      lineCost: item.lineCost,
      inventoryCost: item.inventoryCost,
      inventoryCostKnown: !!item.inventoryCostKnown,
      lineProfit: item.lineProfit,
      stockTracked: item.stockTracked,
      deductedQty: item.deductedQty
    }))

    const doc = {
      schemaVersion: 2,
      clientOrderId: orderId,
      requestHash: hash,
      shopId,
      orderNo: engine.orderNoOf(now, orderId),
      items,
      itemCount: calculated.itemCount,
      originalAmount: calculated.originalAmount,
      itemDiscount: calculated.itemDiscount,
      orderDiscount: calculated.orderDiscount,
      roundOff: calculated.roundOff,
      receivable: calculated.receivable,
      paidAmount,
      changeAmount,
      costTotal: missingCost ? null : costTotal,
      profit: missingCost ? null : calculated.receivable - costTotal,
      payMethod: options.payMethod,
      creditName: '',
      creditPhone: '',
      creditSecure,
      settled: options.payMethod !== 'credit',
      settledAt: null,
      paymentRevision: 0,
      remark: options.remark,
      status: reserveOnly ? 'pending_payment' : 'paid',
      holdExpiresAt,
      reservationProtocolVersion,
      attemptId: strictReservation ? attemptId : '',
      holdToken: strictReservation ? holdToken : '',
      displayPermit: '',
      activatedAt: null,
      displayExpiresAt: null,
      operator: openid,
      operatorName: String(member.nick || '').slice(0, 20),
      createdAt: now,
      updatedAt: now,
      voidedAt: null,
      voidReason: ''
    }

    await transaction.collection('orders').doc(orderDocumentId(shopId, orderId)).set({ data: doc })
    if (!reserveOnly) {
      await writeReportChange(transaction, shopId, 'sale', orderId, reportDayKey(now), now)
      if (options.payMethod !== 'credit' && options.payMethod !== 'gift') {
        await writePaymentEvent(transaction, shopId, orderId, 0, doc, calculated.receivable,
          'confirmed', now, openid, shop.businessEpoch)
      }
      await writeOutbox(
        transaction,
        'sale',
        orderId,
        shopId,
        openid,
        member.nick,
        stockEvents,
        now
      )
    }
    return Object.assign({ id: orderId }, doc)
  }, reserveOnly ? 'reserve' : 'create_order')

  audit(reserveOnly ? 'reserve_succeeded' : 'order_created', {
    shopId,
    orderId,
    operator: openid,
    attemptId: order.attemptId || '',
    duplicated: !!order.duplicated,
    expiresAt: order.holdExpiresAt || null,
    items: (order.items || []).map((item) => ({ goodsId: item.goodsId, qty: item.qty }))
  })
  return { ok: true, data: Object.assign(
    {}, reserveOnly ? order : creditCrypto.publicOrder(order), { serverTime: Date.now() }
  ) }
}

function holdGroups(order) {
  const groups = Object.create(null)
  ;(order.items || []).forEach((item) => {
    if (!item.stockTracked || !(Number(item.deductedQty) > 0)) return
    if (!groups[item.goodsId]) {
      groups[item.goodsId] = {
        goodsId: item.goodsId,
        name: item.name || '',
        categoryId: item.categoryId || 'history_unknown',
        categoryName: item.categoryName || '历史分类未知',
        qty: 0,
        value: 0
      }
    }
    groups[item.goodsId].qty = calc.roundQty(
      groups[item.goodsId].qty + Number(item.deductedQty || 0)
    )
    groups[item.goodsId].value += Math.max(0, Math.round(Number(item.inventoryCost) || 0))
  })
  return groups
}

async function doActivateHold(shopId, member, openid, event) {
  const orderId = String(event.clientOrderId || '').trim()
  const attemptId = String(event.attemptId || '').trim()
  const requestHash = String(event.requestHash || '').trim()
  const holdToken = String(event.holdToken || '').trim()
  if (!validOperationId(orderId) || !validOperationId(attemptId)) {
    throw engine.fail('NO_ID', '缺少有效的亮码订单号')
  }
  if (!requestHash || !holdToken) {
    throw engine.fail('HOLD_CONFLICT', '库存锁验证信息不完整')
  }

  const proposedPermit = crypto.randomBytes(24).toString('hex')
  const order = await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    const current = await getDocumentData(
      transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    )
    const now = Date.now()
    if (!current || current.shopId !== shopId) {
      throw engine.fail('HOLD_EXPIRED', '库存锁定不存在')
    }
    if (current.operator !== openid) {
      throw engine.fail('FORBIDDEN', '只能激活自己发起的收款')
    }
    if (current.status !== 'pending_payment' || Number(current.holdExpiresAt) <= now) {
      throw engine.fail('HOLD_EXPIRED', '库存锁定已失效，请重新确认收款')
    }
    if (
      Number(current.reservationProtocolVersion) < RESERVATION_PROTOCOL_VERSION ||
      current.attemptId !== attemptId ||
      current.requestHash !== requestHash ||
      current.holdToken !== holdToken
    ) {
      throw engine.fail('HOLD_CONFLICT', '库存锁验证信息不一致')
    }

    const displayPermit = current.displayPermit || proposedPermit
    const groups = holdGroups(current)
    for (const goodsId of Object.keys(groups)) {
      const group = groups[goodsId]
      const sid = stockId(shopId, goodsId)
      const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
      const reservations = engine.activeReservations(stock, now)
      const hold = reservations[orderId]
      if (
        !stock ||
        !hold ||
        hold.operator !== openid ||
        hold.attemptId !== attemptId ||
        hold.requestHash !== requestHash ||
        hold.holdToken !== holdToken ||
        Number(hold.expiresAt) <= now
      ) {
        throw engine.fail('HOLD_EXPIRED', '云端库存锁不存在或已经过期')
      }
      if (
        calc.roundQty(hold.qty) !== group.qty ||
        Math.max(0, Math.round(Number(hold.value) || 0)) !== group.value
      ) {
        throw engine.fail('HOLD_CONFLICT', '库存锁数量或成本不一致')
      }
      const totals = engine.reservationTotals(reservations)
      if (totals.qty > calc.roundQty(stock.qty)) {
        throw engine.fail('HOLD_CONFLICT', '商品库存出现超额锁定')
      }
      reservations[orderId] = Object.assign({}, hold, { displayPermit })
      await transaction
        .collection('stock_snap')
        .doc(sid)
        .set({
          data: buildStockDoc(
            shopId,
            goodsId,
            stock.qty,
            stock.value,
            stock.costKnown !== false,
            now,
            reservations
          )
        })
    }

    const patch = {
      displayPermit,
      activatedAt: Number(current.activatedAt) || now,
      displayExpiresAt: Number(current.holdExpiresAt),
      updatedAt: now
    }
    await transaction
      .collection('orders')
      .doc(orderDocumentId(shopId, orderId))
      .update({ data: patch })
    return Object.assign({ id: orderId }, current, patch, {
      serverTime: now,
      reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION
    })
  }, 'activate_hold')

  audit('activate_succeeded', {
    shopId,
    orderId,
    operator: openid,
    attemptId,
    expiresAt: order.holdExpiresAt
  })
  return { ok: true, data: order }
}

async function doHoldStatus(shopId, openid, event) {
  const orderId = String(event.clientOrderId || '').trim()
  const attemptId = String(event.attemptId || '').trim()
  if (!validOperationId(orderId)) {
    throw engine.fail('NO_ID', '缺少有效的亮码订单号')
  }
  await assertBusinessReady(db, shopId, event)
  const current = await getDocumentData(
    db.collection('orders').doc(orderDocumentId(shopId, orderId))
  )
  // 清除经营数据可能与只读查单并行；返回前再检查一次代次。
  await assertBusinessReady(db, shopId, event)
  if (!current) {
    return { ok: true, data: { status: 'missing', id: orderId, serverTime: Date.now() } }
  }
  if (current.shopId !== shopId || current.operator !== openid) {
    throw engine.fail('FORBIDDEN', '订单不属于当前收银员')
  }
  if (
    Number(current.reservationProtocolVersion) >= RESERVATION_PROTOCOL_VERSION &&
    current.attemptId !== attemptId
  ) {
    throw engine.fail('IDEMPOTENCY_CONFLICT', '亮码尝试号不一致')
  }
  const now = Date.now()
  const status =
    current.status === 'pending_payment' && Number(current.holdExpiresAt) <= now
      ? 'expired'
      : current.status
  return {
    ok: true,
    data: Object.assign({ id: orderId }, current, { status, serverTime: now })
  }
}

async function doFinalizeHold(shopId, member, openid, event) {
  const orderId = String(event.clientOrderId || '').trim()
  if (!validOperationId(orderId)) {
    return { ok: false, error: 'NO_ID', message: '缺少有效订单号' }
  }

  const order = await runTransaction(async (transaction) => {
    const shop = await assertBusinessReady(transaction, shopId, event)
    const current = await getDocumentData(
      transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    )
    if (!current || current.shopId !== shopId) throw engine.fail('HOLD_EXPIRED', '库存锁定已失效')
    if (current.operator !== openid) throw engine.fail('FORBIDDEN', '只能确认自己发起的收款')
    if (current.status === 'paid') {
      if (
        Number(current.reservationProtocolVersion) >= RESERVATION_PROTOCOL_VERSION &&
        (current.attemptId !== event.attemptId ||
          current.requestHash !== event.requestHash ||
          current.holdToken !== event.holdToken ||
          current.displayPermit !== event.displayPermit)
      ) {
        throw engine.fail('IDEMPOTENCY_CONFLICT', '订单号已被另一笔亮码请求使用')
      }
      return Object.assign({ id: orderId, duplicated: true }, current)
    }
    if (current.status !== 'pending_payment') throw engine.fail('HOLD_EXPIRED', '库存锁定已失效')
    const now = Date.now()
    const strictReservation =
      Number(current.reservationProtocolVersion) >= RESERVATION_PROTOCOL_VERSION
    if (strictReservation) {
      if (Number(current.holdExpiresAt) <= now) {
        throw engine.fail('HOLD_EXPIRED', '库存锁定已过期，请重新确认收款')
      }
      if (
        !event.requestHash ||
        !event.holdToken ||
        !event.displayPermit ||
        !event.attemptId ||
        current.requestHash !== event.requestHash ||
        current.holdToken !== event.holdToken ||
        current.displayPermit !== event.displayPermit ||
        current.attemptId !== event.attemptId ||
        !current.activatedAt
      ) {
        throw engine.fail('HOLD_CONFLICT', '亮码许可或库存锁验证失败')
      }
    } else if (current.requestHash && event.requestHash && current.requestHash !== event.requestHash) {
      throw engine.fail('IDEMPOTENCY_CONFLICT', '订单内容已经变化')
    }

    const groups = holdGroups(current)
    const stockEvents = []
    for (const goodsId of Object.keys(groups)) {
      const group = groups[goodsId]
      const sid = stockId(shopId, goodsId)
      const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
      const rawReservations = stock && stock.reservations
      const hold = rawReservations && rawReservations[orderId]
      if (
        !stock ||
        !hold ||
        hold.requestHash !== current.requestHash ||
        (strictReservation &&
          (Number(hold.expiresAt) <= now ||
            hold.operator !== openid ||
            hold.attemptId !== current.attemptId ||
            hold.holdToken !== current.holdToken ||
            hold.displayPermit !== current.displayPermit))
      ) {
        throw engine.fail('HOLD_EXPIRED', '库存锁定已失效，请重新确认收款')
      }

      const holdQty = calc.roundQty(hold.qty)
      const holdValue = Math.max(0, Math.round(Number(hold.value) || 0))
      if (holdQty !== group.qty || holdValue !== group.value) {
        throw engine.fail('HOLD_CONFLICT', '库存锁定数据不一致，请重新确认收款')
      }

      const beforeQty = calc.roundQty(stock.qty)
      const beforeValue = Math.max(0, Math.round(Number(stock.value) || 0))
      const reservations = engine.activeReservations(stock, now)
      const totals = engine.reservationTotals(reservations)
      if (totals.qty > beforeQty || totals.value > beforeValue) {
        throw engine.fail('HOLD_CONFLICT', '库存锁定总量与库存不一致，请重新确认收款')
      }
      if (beforeQty < holdQty || beforeValue < holdValue) {
        throw engine.fail('HOLD_CONFLICT', '库存锁定数据不一致，请重新确认收款')
      }
      const afterQty = calc.roundQty(beforeQty - holdQty)
      const afterValue = afterQty === 0 ? 0 : Math.max(0, beforeValue - holdValue)
      delete reservations[orderId]

      await transaction
        .collection('stock_snap')
        .doc(sid)
        .set({
          data: buildStockDoc(
            shopId,
            goodsId,
            afterQty,
            afterValue,
            stock.costKnown !== false,
            now,
            reservations
          )
        })
      stockEvents.push({
        goodsId,
        name: group.name,
        categoryId: group.categoryId,
        categoryName: group.categoryName,
        type: 'sale',
        qtyDelta: -holdQty,
        valueDelta: -holdValue,
        beforeQty,
        afterQty,
        beforeValue,
        afterValue
      })
    }

    const patch = {
      status: 'paid',
      holdExpiresAt: null,
      displayExpiresAt: null,
      updatedAt: now
    }
    await transaction
      .collection('orders')
      .doc(orderDocumentId(shopId, orderId))
      .update({ data: patch })
    await writeReportChange(transaction, shopId, 'sale', orderId, reportDayKey(current.createdAt), now)
    await writePaymentEvent(transaction, shopId, orderId, 0, current,
      current.receivable, 'confirmed', now, openid, shop.businessEpoch)
    await writeOutbox(
      transaction,
      'sale',
      orderId,
      shopId,
      openid,
      member.nick,
      stockEvents,
      now
    )
    return Object.assign({ id: orderId }, current, patch)
  }, 'finalize_hold')

  audit('finalize_succeeded', {
    shopId,
    orderId,
    operator: openid,
    duplicated: !!order.duplicated,
    attemptId: order.attemptId || ''
  })
  return { ok: true, data: order }
}

async function doCancelHold(shopId, member, openid, event) {
  const orderId = String(event.clientOrderId || '').trim()
  if (!validOperationId(orderId)) {
    return { ok: false, error: 'NO_ID', message: '缺少有效订单号' }
  }

  const result = await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    const current = await getDocumentData(
      transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    )
    if (!current) {
      if (
        protocolOf(event) >= RESERVATION_PROTOCOL_VERSION &&
        validOperationId(event.attemptId)
      ) {
        const now = Date.now()
        await transaction
          .collection('orders')
          .doc(orderDocumentId(shopId, orderId))
          .set({
            data: {
              shopId,
              clientOrderId: orderId,
              // 取消请求可能先于超时的 reserve 到达。保留墓碑可阻止迟到请求重新锁库存，
              // 但它不是经营订单，sync 必须过滤该状态。
              status: 'hold_cancelled',
              operator: openid,
              operatorName: String(member.nick || '').slice(0, 20),
              reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
              attemptId: String(event.attemptId),
              createdAt: now,
              updatedAt: now,
              holdExpiresAt: null
            }
          })
        return { released: true, missing: true, tombstone: true }
      }
      return { released: true, missing: true }
    }
    if (current.shopId !== shopId) throw engine.fail('FORBIDDEN', '订单不属于当前摊位')
    if (current.status === 'paid') throw engine.fail('ALREADY_PAID', '订单已经完成，不能释放库存')
    if (current.status !== 'pending_payment') return { released: true }
    if (current.operator !== openid && member.role !== 'owner') {
      throw engine.fail('FORBIDDEN', '只能取消自己发起的收款')
    }
    if (
      Number(current.reservationProtocolVersion) >= RESERVATION_PROTOCOL_VERSION &&
      current.attemptId &&
      String(event.attemptId || '') !== current.attemptId
    ) {
      throw engine.fail('IDEMPOTENCY_CONFLICT', '取消请求与当前亮码尝试不一致')
    }

    const groups = holdGroups(current)
    const now = Date.now()
    for (const goodsId of Object.keys(groups)) {
      const sid = stockId(shopId, goodsId)
      const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
      if (!stock) continue
      const reservations = engine.activeReservations(stock, now)
      delete reservations[orderId]
      await transaction
        .collection('stock_snap')
        .doc(sid)
        .set({
          data: buildStockDoc(
            shopId,
            goodsId,
            stock.qty,
            stock.value,
            stock.costKnown !== false,
            now,
            reservations
          )
        })
    }
    if (Number(current.reservationProtocolVersion) >= RESERVATION_PROTOCOL_VERSION) {
      // 已建立的锁也保留取消墓碑，阻止超时的同订单 reserve 重试重新锁库存。
      await transaction.collection('orders').doc(orderDocumentId(shopId, orderId)).update({
        data: {
          status: 'hold_cancelled',
          updatedAt: now,
          holdExpiresAt: null,
          holdToken: '',
          displayPermit: ''
        }
      })
      return { released: true, tombstone: true }
    }
    await transaction.collection('orders').doc(orderDocumentId(shopId, orderId)).remove()
    return { released: true }
  }, 'cancel_hold')

  audit('cancel_succeeded', {
    shopId,
    orderId,
    operator: openid,
    missing: !!result.missing
  })
  return { ok: true, data: result }
}

/* ------------------------ 过期库存锁维护与对账 ------------------------ */

async function claimHoldMaintenance(shopId, event, now) {
  return await runTransaction(async (transaction) => {
    const shop = await assertBusinessReady(transaction, shopId, event)
    const lastAt = Math.max(0, Number(shop.holdMaintenanceAt) || 0)
    if (now - lastAt < HOLD_MAINTENANCE_LEASE_MS) return false
    await transaction.collection('shops').doc(shopId).update({
      data: { holdMaintenanceAt: now }
    })
    return true
  }, 'claim_hold_maintenance')
}

async function expirePendingHold(shopId, event, orderId, now) {
  return await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    const reference = transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    const current = await getDocumentData(reference)
    if (
      !current ||
      current.shopId !== shopId ||
      current.status !== 'pending_payment' ||
      Number(current.holdExpiresAt) > now
    ) {
      return false
    }

    const groups = holdGroups(current)
    for (const goodsId of Object.keys(groups)) {
      const sid = stockId(shopId, goodsId)
      const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
      if (!stock) continue
      // activeReservations 同时剪掉同一库存快照中其他已经过期的残留锁。
      const reservations = engine.activeReservations(stock, now)
      delete reservations[orderId]
      await transaction
        .collection('stock_snap')
        .doc(sid)
        .set({
          data: buildStockDoc(
            shopId,
            goodsId,
            stock.qty,
            stock.value,
            stock.costKnown !== false,
            now,
            reservations
          )
        })
    }

    await reference.update({
      data: {
        status: 'hold_expired',
        expiredAt: now,
        updatedAt: now,
        holdToken: '',
        displayPermit: ''
      }
    })
    return true
  }, 'expire_hold')
}

async function removeOldHoldDocuments(shopId, status, cutoff) {
  const result = await db
    .collection('orders')
    .where({ shopId, status })
    .orderBy('createdAt', 'asc')
    .limit(HOLD_MAINTENANCE_BATCH)
    .get()
  let removed = 0
  for (const order of result.data || []) {
    const timestamp = Number(order.updatedAt || order.createdAt) || 0
    if (!timestamp || timestamp > cutoff) continue
    await db.collection('orders').doc(order._id).remove()
    removed++
  }
  return removed
}

async function doMaintainHolds(shopId, openid, event) {
  const now = Date.now()
  const claimed = await claimHoldMaintenance(shopId, event, now)
  if (!claimed) {
    return {
      ok: true,
      data: {
        skipped: true,
        reason: 'LEASED',
        maintenanceVersion: HOLD_MAINTENANCE_VERSION,
        serverTime: now
      }
    }
  }

  let expired = 0
  for (let round = 0; round < HOLD_MAINTENANCE_ROUNDS; round++) {
    const pendingResult = await db
      .collection('orders')
      .where({ shopId, status: 'pending_payment' })
      .orderBy('createdAt', 'asc')
      .limit(HOLD_MAINTENANCE_BATCH)
      .get()
    let handled = 0
    for (const order of pendingResult.data || []) {
      if (Number(order.holdExpiresAt) > now) continue
      const orderId = clientOrderIdOf(order, shopId)
      if (!validOperationId(orderId)) continue
      if (await expirePendingHold(shopId, event, orderId, now)) {
        expired++
        handled++
      }
    }
    // 全部是未过期记录或发生并发变更时停止，避免空转。
    if (!handled) break
  }

  const tombstonesRemoved = await removeOldHoldDocuments(
    shopId,
    'hold_cancelled',
    now - HOLD_TOMBSTONE_TTL_MS
  )
  const expiredMarkersRemoved = await removeOldHoldDocuments(
    shopId,
    'hold_expired',
    now - HOLD_EXPIRED_RETENTION_MS
  )
  const data = {
    skipped: false,
    expired,
    tombstonesRemoved,
    expiredMarkersRemoved,
    maintenanceVersion: HOLD_MAINTENANCE_VERSION,
    serverTime: Date.now()
  }
  audit('hold_maintenance_completed', Object.assign({ shopId, operator: openid }, data))
  return { ok: true, data }
}

async function doHoldHealth(shopId, event) {
  const now = Date.now()
  const shop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!shop) throw engine.fail('NO_SHOP', '摊位不存在')
  if (shop.businessResetting === true) {
    throw engine.fail('DATA_RESETTING', '店长正在清除经营数据，请稍后刷新')
  }
  const businessEpoch = epochOf(shop.businessEpoch)
  if (epochOf(event && event.businessEpoch) !== businessEpoch) {
    throw engine.fail('DATA_RESET', '经营数据已经重置，请先下拉刷新', { businessEpoch })
  }
  const [pendingCountResult, tombstoneCountResult, markerCountResult, pendingResult, paidResult] =
    await Promise.all([
      db.collection('orders').where({ shopId, status: 'pending_payment' }).count(),
      db.collection('orders').where({ shopId, status: 'hold_cancelled' }).count(),
      db.collection('orders').where({ shopId, status: 'hold_expired' }).count(),
      db
        .collection('orders')
        .where({ shopId, status: 'pending_payment' })
        .orderBy('createdAt', 'asc')
        .limit(100)
        .get(),
      db
        .collection('orders')
        .where({ shopId, status: 'paid' })
        .orderBy('createdAt', 'desc')
        .limit(HEALTH_ORDER_QUERY_SAMPLE)
        .get()
    ])

  const pendingTotal = Number(pendingCountResult.total) || 0
  const pendingSample = pendingResult.data || []
  const expiredPending = pendingSample.filter(
    (order) => !(Number(order.holdExpiresAt) > now)
  ).length
  const paidOrders = paidResult.data || []
  // 未启用库存跟踪的成交不会产生库存变动，也就不会写 sale outbox；不得误报为缺流水。
  const trackedPaidOrders = paidOrders
    .filter((order) => engine.needsSaleOutbox(order))
    .slice(0, HEALTH_TRACKED_ORDER_SAMPLE)
  const outboxes = await Promise.all(
    trackedPaidOrders.map((order) =>
      getDocumentData(
        db
          .collection('stock_outbox')
          .doc(outboxId(shopId, 'sale', clientOrderIdOf(order, shopId)))
      )
    )
  )
  const missingOrderIds = []
  const mismatchedOrderIds = []
  outboxes.forEach((item, index) => {
    if (!item) {
      missingOrderIds.push(clientOrderIdOf(trackedPaidOrders[index], shopId) || 'unknown')
    } else if (!engine.saleOutboxMatchesOrder(trackedPaidOrders[index], item)) {
      mismatchedOrderIds.push(clientOrderIdOf(trackedPaidOrders[index], shopId) || 'unknown')
    }
  })
  const missingSaleOutbox = missingOrderIds.length
  const mismatchedSaleOutbox = mismatchedOrderIds.length
  // 健康检查跨多个读取；清除数据期间的结果不可用于判断是否缺流水。
  await assertBusinessReady(db, shopId, event)
  if (missingSaleOutbox) {
    audit('integrity_missing_sale_outbox', {
      shopId,
      missingSaleOutbox,
      orderIds: missingOrderIds
    })
  }
  if (mismatchedSaleOutbox) {
    audit('integrity_mismatched_sale_outbox', {
      shopId,
      mismatchedSaleOutbox,
      orderIds: mismatchedOrderIds
    })
  }

  return {
    ok: true,
    data: {
      maintenanceVersion: HOLD_MAINTENANCE_VERSION,
      pendingTotal,
      activePending: Math.max(0, pendingTotal - expiredPending),
      expiredPending,
      pendingSampleLimited: pendingTotal > pendingSample.length,
      cancelTombstones: Number(tombstoneCountResult.total) || 0,
      expiredMarkers: Number(markerCountResult.total) || 0,
      recentPaidSampled: paidOrders.length,
      recentPaidChecked: trackedPaidOrders.length,
      missingSaleOutbox,
      mismatchedSaleOutbox,
      serverTime: now
    }
  }
}

async function doMigrateCredit(shopId, event) {
  // Validate the deployment key before touching any historical order.
  creditCrypto.encrypt('', '')
  await assertBusinessReady(db, shopId, event)
  const cursor = String(event.cursor || '')
  if (cursor && !/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) {
    throw engine.fail('BAD_CURSOR', '迁移游标不正确')
  }
  const condition = cursor
    ? { shopId, payMethod: 'credit', _id: _.gt(cursor) }
    : { shopId, payMethod: 'credit' }
  const result = await db.collection('orders').where(condition)
    .orderBy('_id', 'asc').limit(50).get()
  const page = result.data || []
  let migrated = 0
  for (const order of page) {
    if (order.creditSecure) {
      if (order.creditName || order.creditPhone) {
        await db.collection('orders').doc(order._id).update({
          data: { creditName: '', creditPhone: '' }
        })
        migrated++
      }
      continue
    }
    if (!order.creditName && !order.creditPhone) continue
    const creditSecure = creditCrypto.encrypt(order.creditName, order.creditPhone)
    await db.collection('orders').doc(order._id).update({
      data: { creditSecure, creditName: '', creditPhone: '' }
    })
    migrated++
  }
  await assertBusinessReady(db, shopId, event)
  return { migrated, scanned: page.length, hasMore: page.length === 50,
    cursor: page.length ? String(page[page.length - 1]._id) : cursor }
}

async function doAuditSalesPage(shopId, event) {
  await assertBusinessReady(db, shopId, event)
  const through = Math.round(Number(event.through) || Date.now())
  const source = event.cursor || null
  const cursor = source && Number.isSafeInteger(Number(source.at)) &&
    String(source.id || '').length > 0 && String(source.id || '').length <= 200
    ? { at: Number(source.at), id: String(source.id) } : null
  if (!Number.isSafeInteger(through) || through <= 0 || through > Date.now() + 1000 ||
      (source && (!cursor || cursor.at > through))) {
    throw engine.fail('BAD_CURSOR', '全量对账游标不正确')
  }
  const condition = cursor ? _.or([
    { shopId, createdAt: _.lt(cursor.at) },
    { shopId, createdAt: cursor.at, _id: _.lt(cursor.id) }
  ]) : { shopId, createdAt: _.lte(through) }
  const result = await db.collection('orders').where(condition)
    .orderBy('createdAt', 'desc').orderBy('_id', 'desc').limit(40).get()
  const page = result.data || []
  const sales = page.filter((order) => order.status === 'paid' || order.status === 'void')
  const tracked = sales.filter(engine.needsSaleOutbox)
  const outboxes = await Promise.all(tracked.map((order) =>
    getDocumentData(db.collection('stock_outbox')
      .doc(outboxId(shopId, 'sale', clientOrderIdOf(order, shopId))))))
  const missing = []
  const mismatched = []
  outboxes.forEach((outbox, index) => {
    const orderId = clientOrderIdOf(tracked[index], shopId)
    if (!outbox) missing.push(orderId)
    else if (!engine.saleOutboxMatchesOrder(tracked[index], outbox)) mismatched.push(orderId)
  })
  await assertBusinessReady(db, shopId, event)
  return {
    through, scanned: sales.length, checked: tracked.length,
    missing, mismatched, hasMore: page.length === 40,
    cursor: page.length ? { at: Number(page[page.length - 1].createdAt),
      id: String(page[page.length - 1]._id) } : cursor
  }
}

/* ------------------------------ 撤单 ------------------------------ */

async function doVoid(shopId, member, openid, event) {
  const orderId = String(event.orderId || '').trim()
  const reason = String(event.reason || '').trim().slice(0, 50)
  if (!validOperationId(orderId)) {
    return { ok: false, error: 'NO_ID', message: '缺少有效订单号' }
  }
  if (!reason) return { ok: false, error: 'NO_REASON', message: '请填写撤单原因' }

  const result = await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    const order = await getDocumentData(
      transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    )
    if (!order || order.shopId !== shopId) throw engine.fail('NO_ORDER', '订单不存在')
    if (member.role !== 'owner' && order.operator !== openid) {
      throw engine.fail('FORBIDDEN', '店员只能撤销自己创建的订单')
    }
    if (order.status === 'void') return order
    if (order.status === 'pending_payment') {
      throw engine.fail('HOLD_PENDING', '待付款订单只能通过取消收款释放库存')
    }
    if (order.status !== 'paid') {
      throw engine.fail('ORDER_STATE', '只有已付款订单可以撤单')
    }
    if (order.schemaVersion !== 2) {
      throw engine.fail('LEGACY_ORDER', '旧订单缺少库存成本快照，不能自动撤单')
    }

    const groups = Object.create(null)
    ;(order.items || []).forEach((item) => {
      if (!item.stockTracked || !(Number(item.deductedQty) > 0)) return
      const inventoryCost =
        item.inventoryCost !== null && item.inventoryCost !== undefined
          ? Math.round(Number(item.inventoryCost) || 0)
          : item.lineCost !== null && item.lineCost !== undefined
          ? Math.round(Number(item.lineCost) || 0)
          : null
      if (inventoryCost === null) {
        throw engine.fail('BAD_ORDER_COST', '订单缺少库存成本，不能自动撤单')
      }
      if (!groups[item.goodsId]) {
        groups[item.goodsId] = {
          goodsId: item.goodsId,
          name: item.name || '',
          qty: 0,
          value: 0,
          costKnown: !!item.inventoryCostKnown
        }
      }
      groups[item.goodsId].qty = calc.roundQty(groups[item.goodsId].qty + Number(item.deductedQty))
      groups[item.goodsId].value += inventoryCost
      groups[item.goodsId].costKnown =
        groups[item.goodsId].costKnown || !!item.inventoryCostKnown
    })

    const events = []
    const now = Date.now()
    for (const goodsId of Object.keys(groups)) {
      const group = groups[goodsId]
      const sid = stockId(shopId, goodsId)
      const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
      const beforeQty = stock ? calc.roundQty(stock.qty) : 0
      const beforeValue = stock ? Math.max(0, Math.round(Number(stock.value) || 0)) : 0
      const beforeCostKnown = stock && stock.costKnown !== undefined ? !!stock.costKnown : false
      const reservations = engine.activeReservations(stock, now)
      const afterQty = calc.roundQty(beforeQty + group.qty)
      const afterValue = beforeValue + group.value

      await transaction
        .collection('stock_snap')
        .doc(sid)
        .set({
          data: buildStockDoc(
            shopId,
            goodsId,
            afterQty,
            afterValue,
            beforeCostKnown || group.costKnown,
            now,
            reservations
          )
        })

      events.push({
        goodsId,
        name: group.name,
        categoryId: group.categoryId,
        categoryName: group.categoryName,
        type: 'void',
        qtyDelta: group.qty,
        valueDelta: group.value,
        beforeQty,
        afterQty,
        beforeValue,
        afterValue
      })
    }

    const patch = {
      status: 'void',
      voidedAt: now,
      voidReason: reason,
      voidOperator: openid,
      voidOperatorName: String(member.nick || '').slice(0, 20),
      updatedAt: now
    }
    await transaction
      .collection('orders')
      .doc(orderDocumentId(shopId, orderId))
      .update({ data: patch })
    await writeReportChange(transaction, shopId, 'void_sale', orderId, reportDayKey(order.createdAt), now)
    await writeReportChange(transaction, shopId, 'void_event', orderId, reportDayKey(now), now)
    await writeOutbox(transaction, 'void', orderId, shopId, openid, member.nick, events, now)
    return Object.assign({}, order, patch)
  }, 'void_order')

  return { ok: true, data: Object.assign({ id: orderId }, result) }
}

/* ------------------------------ 赊账结清 ------------------------------ */

async function doSettle(shopId, member, openid, event) {
  const orderId = String(event.orderId || '').trim()
  if (!validOperationId(orderId)) {
    return { ok: false, error: 'NO_ID', message: '缺少有效订单号' }
  }

  const result = await runTransaction(async (transaction) => {
    const shop = await assertBusinessReady(transaction, shopId, event)
    const order = await getDocumentData(
      transaction.collection('orders').doc(orderDocumentId(shopId, orderId))
    )
    if (!order || order.shopId !== shopId) throw engine.fail('NO_ORDER', '订单不存在')
    if (member.role !== 'owner' && order.operator !== openid) {
      throw engine.fail('FORBIDDEN', '店员只能处理自己的赊账订单')
    }
    if (order.status !== 'paid') throw engine.fail('ORDER_VOID', '已撤单订单不能结清')
    if (order.payMethod !== 'credit') throw engine.fail('NOT_CREDIT', '这单不是赊账')

    const settled = !!event.settled
    if (!!order.settled === settled) return Object.assign({ id: orderId, duplicated: true }, order)
    const now = Date.now()
    const paymentRevision = Math.max(0, Math.round(Number(order.paymentRevision) || 0)) + 1
    const patch = {
      settled,
      settledAt: settled ? now : null,
      paymentRevision,
      settledOperator: openid,
      settledOperatorName: String(member.nick || '').slice(0, 20),
      updatedAt: now
    }
    await transaction
      .collection('orders')
      .doc(orderDocumentId(shopId, orderId))
      .update({ data: patch })
    await writePaymentEvent(transaction, shopId, orderId, paymentRevision, order,
      settled ? order.receivable : -order.receivable,
      settled ? 'credit_settled' : 'credit_reversed', now, openid, shop.businessEpoch)
    return Object.assign({}, order, patch)
  }, 'settle_credit')

  return { ok: true, data: Object.assign({ id: orderId }, result) }
}

/* ------------------------------ 入库 / 盘点 / 成本重估 ------------------------------ */

async function productAndStock(transaction, shopId, goodsId) {
  if (!validOperationId(goodsId)) {
    throw engine.fail('BAD_GOODS_ID', '商品编号不正确')
  }
  const product = await getDocumentData(
    transaction.collection('products').doc(scopedResourceId(shopId, goodsId))
  )
  assertProduct(product, shopId, goodsId)

  const sid = stockId(shopId, goodsId)
  const stock = await getDocumentData(transaction.collection('stock_snap').doc(sid))
  const reservations = engine.activeReservations(stock, Date.now())
  return {
    product,
    sid,
    qty: stock ? calc.roundQty(stock.qty) : 0,
    value: stock ? Math.max(0, Math.round(Number(stock.value) || 0)) : 0,
    reservations,
    hasReservations: Object.keys(reservations).length > 0,
    costKnown:
      stock && stock.costKnown !== undefined ? !!stock.costKnown : product.hasCost === true
  }
}

async function assertInventoryPermission(transaction, shopId, member, action) {
  if (member.role === 'owner') return
  const actor = await getDocumentData(transaction.collection('members').doc(member._id))
  if (!actor || actor.shopId !== shopId ||
      !memberPermissions.allows(actor, action) ||
      (action === 'restock' && !memberPermissions.allows(actor, 'manageCost'))) {
    throw engine.fail('FORBIDDEN', '库存操作权限已变化，请刷新后重试')
  }
}

async function doRestock(shopId, member, openid, event) {
  const goodsId = String(event.goodsId || '').trim()
  const qty = engine.normalizeStockQty(event.qty, false)
  const unitPrice = engine.normalizeMoney(event.unitPrice, 'BAD_PRICE', '进货单价不正确')
  const remark = String(event.remark || '').trim().slice(0, 100)
  const operationId = inventoryOperationId(event)
  const requestHash = inventoryRequestHash('restock', operationId, {
    goodsId,
    qty,
    unitPrice,
    remark
  })

  const result = await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    await assertInventoryPermission(transaction, shopId, member, 'restock')
    const replay = await inventoryReplay(
      transaction,
      shopId,
      'restock',
      operationId,
      requestHash
    )
    if (replay) return replay

    const current = await productAndStock(transaction, shopId, goodsId)
    const now = Date.now()
    const amount = Math.round(qty * unitPrice)
    const afterQty = calc.roundQty(current.qty + qty)
    if (afterQty > engine.MAX_QTY) {
      throw engine.fail('BAD_QTY', '入库后库存不能超过 ' + engine.MAX_QTY)
    }
    const afterValue = current.value + amount
    const afterCostKnown = current.qty <= 0 || current.costKnown

    await transaction
      .collection('stock_snap')
      .doc(current.sid)
      .set({
        data: buildStockDoc(
          shopId,
          goodsId,
          afterQty,
          afterValue,
          afterCostKnown,
          now,
          current.reservations
        )
      })
    await transaction.collection('products').doc(scopedResourceId(shopId, goodsId)).update({
      data: { cost: unitPrice, hasCost: true, version: (Number(current.product.version) || 0) + 1, updatedAt: now }
    })

    const eventItem = {
      goodsId,
      name: current.product.name || '',
      categoryId: current.product.categoryId || 'history_unknown',
      categoryName: current.product.categoryName || '历史分类未知',
      type: 'restock',
      qtyDelta: qty,
      valueDelta: amount,
      unitPrice,
      beforeQty: current.qty,
      afterQty,
      beforeValue: current.value,
      afterValue,
      remark
    }
    const operationResult = {
      qty: afterQty,
      value: afterValue,
      avgCost: Math.round(afterValue / afterQty)
    }
    await writeOutbox(
      transaction,
      'restock',
      operationId,
      shopId,
      openid,
      member.nick,
      [eventItem],
      now,
      { requestHash, result: operationResult }
    )
    return operationResult
  }, 'restock')

  return { ok: true, data: result }
}

async function doAdjust(shopId, member, openid, event) {
  const goodsId = String(event.goodsId || '').trim()
  const actual = engine.normalizeStockQty(event.actualQty, true)
  const remark = String(event.remark || '').trim().slice(0, 100)
  const operationId = inventoryOperationId(event)
  const requestHash = inventoryRequestHash('adjust', operationId, {
    goodsId,
    actual,
    remark
  })

  const result = await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    await assertInventoryPermission(transaction, shopId, member, 'stocktake')
    const replay = await inventoryReplay(
      transaction,
      shopId,
      'adjust',
      operationId,
      requestHash
    )
    if (replay) return replay

    const current = await productAndStock(transaction, shopId, goodsId)
    if (current.hasReservations) {
      throw engine.fail('STOCK_LOCKED', '有顾客正在付款，暂时不能盘点这个商品')
    }
    const now = Date.now()
    const afterValue =
      current.qty > 0
        ? Math.round((current.value * actual) / current.qty)
        : Math.round(actual * Math.max(0, Number(current.product.cost) || 0))
    const afterCostKnown = current.qty > 0 ? current.costKnown : current.product.hasCost === true

    if (
      actual === current.qty &&
      afterValue === current.value &&
      afterCostKnown === current.costKnown
    ) {
      return { changed: false, qty: current.qty, value: current.value }
    }

    await transaction
      .collection('stock_snap')
      .doc(current.sid)
      .set({
        data: buildStockDoc(
          shopId,
          goodsId,
          actual,
          afterValue,
          afterCostKnown,
          now,
          current.reservations
        )
      })

    const eventItem = {
      goodsId,
      name: current.product.name || '',
      categoryId: current.product.categoryId || 'history_unknown',
      categoryName: current.product.categoryName || '历史分类未知',
      type: 'adjust',
      qtyDelta: calc.roundQty(actual - current.qty),
      valueDelta: afterValue - current.value,
      beforeQty: current.qty,
      afterQty: actual,
      beforeValue: current.value,
      afterValue,
      remark
    }
    const operationResult = {
      changed: true,
      delta: eventItem.qtyDelta,
      before: current.qty,
      after: actual,
      value: afterValue
    }
    await writeOutbox(
      transaction,
      'adjust',
      operationId,
      shopId,
      openid,
      member.nick,
      [eventItem],
      now,
      { requestHash, result: operationResult }
    )
    return operationResult
  }, 'adjust_stock')

  return { ok: true, data: result }
}

async function doRevalue(shopId, member, openid, event) {
  const goodsId = String(event.goodsId || '').trim()
  const totalValue = engine.normalizeMoney(
    event.totalValue,
    'BAD_VALUE',
    '库存总成本不正确',
    999999999
  )
  const reason = String(event.reason || '').trim().slice(0, 100)
  if (!reason) return { ok: false, error: 'NO_REASON', message: '请填写成本重估原因' }
  const operationId = inventoryOperationId(event)
  const requestHash = inventoryRequestHash('revalue', operationId, {
    goodsId,
    totalValue,
    reason
  })

  const result = await runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, event)
    await assertInventoryPermission(transaction, shopId, member, 'manageCost')
    const replay = await inventoryReplay(
      transaction,
      shopId,
      'revalue',
      operationId,
      requestHash
    )
    if (replay) return replay

    const current = await productAndStock(transaction, shopId, goodsId)
    if (current.hasReservations) {
      throw engine.fail('STOCK_LOCKED', '有顾客正在付款，暂时不能重估这个商品的成本')
    }
    if (current.qty <= 0 && totalValue !== 0) {
      throw engine.fail('BAD_VALUE', '库存为 0 时库存总成本只能为 0')
    }
    const now = Date.now()
    await transaction
      .collection('stock_snap')
      .doc(current.sid)
      .set({
        data: buildStockDoc(
          shopId,
          goodsId,
          current.qty,
          totalValue,
          true,
          now,
          current.reservations
        )
      })

    const eventItem = {
      goodsId,
      name: current.product.name || '',
      categoryId: current.product.categoryId || 'history_unknown',
      categoryName: current.product.categoryName || '历史分类未知',
      type: 'revalue',
      qtyDelta: 0,
      valueDelta: totalValue - current.value,
      beforeQty: current.qty,
      afterQty: current.qty,
      beforeValue: current.value,
      afterValue: totalValue,
      remark: reason
    }
    const operationResult = {
      qty: current.qty,
      value: totalValue,
      avgCost: current.qty > 0 ? Math.round(totalValue / current.qty) : 0
    }
    await writeOutbox(
      transaction,
      'revalue',
      operationId,
      shopId,
      openid,
      member.nick,
      [eventItem],
      now,
      { requestHash, result: operationResult }
    )
    return operationResult
  }, 'revalue_stock')

  return { ok: true, data: result }
}

/* ------------------------------ 入口 ------------------------------ */

function restrictedResponse(response, member) {
  if (!response || !response.ok || memberPermissions.allows(member, 'viewCost') ||
      memberPermissions.allows(member, 'manageCost')) return response
  function strip(value) {
    if (Array.isArray(value)) return value.map(strip)
    if (!value || typeof value !== 'object') return value
    const result = {}
    Object.keys(value).forEach((key) => {
      if (/cost|profit|margin|stockValue|inventoryValue|^unitPrice$|^valueDelta$|^beforeValue$|^afterValue$|^avgCost$/i.test(key)) return
      if (key === 'value' && (Object.prototype.hasOwnProperty.call(value, 'costKnown') ||
          Object.prototype.hasOwnProperty.call(value, 'qtyDelta'))) return
      result[key] = key === 'costKnown' ? false : strip(value[key])
    })
    return result
  }
  return Object.assign({}, response, { data: strip(response.data) })
}

exports.main = async (event) => {
  event = event || {}
  const { OPENID } = cloud.getWXContext()

  try {
    // 旧页面离开时仍允许释放已有库存锁；除此之外所有业务请求都必须通过版本门禁。
    if (String(event.action || '') !== 'cancelHold') {
      await versionGate.assertClientVersion(db, event)
    }
    const member = await getMember(OPENID)
    if (!member) return { ok: false, error: 'NO_SHOP', message: '还没绑定摊位' }
    await memberGuard.assertAllowed(db, member)

    const shopId = member.shopId
    const action = event.action || 'create'

    // 微信和支付宝必须先 reserve 再 finalize。即使伪造新版本号，也不能再走旧版直接成交入口。
    if (
      action === 'create' &&
      (String(event.payMethod || '') === 'wechat' || String(event.payMethod || '') === 'alipay')
    ) {
      return {
        ok: false,
        error: 'QR_RESERVATION_REQUIRED',
        message: '当前二维码结算流程已停用，请重新打开小程序并使用最新版本'
      }
    }

    if (action === 'diagnose') {
      const calculation = calc.calcOrder(diagnosticContract.input())
      return {
        ok: true,
        data: {
          serverTime: Date.now(),
          calculation: diagnosticContract.summarize(calculation),
          reservationSupported: true,
          reservationTtlMs: HOLD_TTL_MS,
          reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
          activationSupported: true,
          holdStatusSupported: true,
          holdMaintenanceSupported: true,
          holdHealthSupported: true,
          holdMaintenanceVersion: HOLD_MAINTENANCE_VERSION,
          holdMaintenanceBatch: HOLD_MAINTENANCE_BATCH,
          holdMaintenanceRounds: HOLD_MAINTENANCE_ROUNDS,
          strictReservationRequired: true,
          cancelTombstoneOnExistingHold: true,
          saleOutboxQuantityCheck: true,
          fullAuditSupported: true,
          creditEncryptionSupported: true,
          creditKeyReady: creditCrypto.isReady(),
          transactionRetryLimit: TRANSACTION_RETRY_LIMIT,
          nameConflictGuard: true,
          schemaVersion: 3
        }
      }
    }

    if (protocolOf(event) > RESERVATION_PROTOCOL_VERSION) {
      return {
        ok: false,
        error: 'PROTOCOL_UNSUPPORTED',
        message: '客户端亮码协议高于当前云端版本，请先部署最新 checkout 云函数'
      }
    }
    if (action === 'reserve') {
      if (protocolOf(event) < RESERVATION_PROTOCOL_VERSION) {
        throw engine.fail('PROTOCOL_UNSUPPORTED', '亮码库存锁协议过旧，请更新小程序后重试')
      }
      return restrictedResponse(await doCreate(shopId, member, OPENID, event, true), member)
    }
    if (action === 'activateHold') return restrictedResponse(await doActivateHold(shopId, member, OPENID, event), member)
    if (action === 'holdStatus') return restrictedResponse(await doHoldStatus(shopId, OPENID, event), member)
    if (action === 'maintainHolds') return restrictedResponse(await doMaintainHolds(shopId, OPENID, event), member)
    if (action === 'holdHealth') return restrictedResponse(await doHoldHealth(shopId, event), member)
    if (action === 'auditSalesPage') {
      requireOwner(member)
      return { ok: true, data: await doAuditSalesPage(shopId, event) }
    }
    if (action === 'migrateCredit') {
      requireOwner(member)
      return { ok: true, data: await doMigrateCredit(shopId, event) }
    }
    if (action === 'finalize') return restrictedResponse(await doFinalizeHold(shopId, member, OPENID, event), member)
    if (action === 'cancelHold') return restrictedResponse(await doCancelHold(shopId, member, OPENID, event), member)
    if (action === 'void') return restrictedResponse(await doVoid(shopId, member, OPENID, event), member)
    if (action === 'settle') return restrictedResponse(await doSettle(shopId, member, OPENID, event), member)
    if (action === 'restock') {
      requirePermission(member, 'restock', '未开放入库权限')
      requirePermission(member, 'manageCost', '入库需要同时开放成本修改权限')
      return restrictedResponse(await doRestock(shopId, member, OPENID, event), member)
    }
    if (action === 'adjust') {
      requirePermission(member, 'stocktake', '未开放盘点权限')
      return restrictedResponse(await doAdjust(shopId, member, OPENID, event), member)
    }
    if (action === 'revalue') {
      requirePermission(member, 'manageCost', '未开放成本重估权限')
      return restrictedResponse(await doRevalue(shopId, member, OPENID, event), member)
    }
    if (action !== 'create') return { ok: false, error: 'BAD_ACTION', message: '未知操作' }

    return restrictedResponse(await doCreate(shopId, member, OPENID, event), member)
  } catch (error) {
    const action = String(event.action || 'create')
    const orderId = String(event.clientOrderId || event.orderId || '')
    if (isTransactionConflict(error)) {
      audit('transaction_conflict_exhausted', { action, orderId, operator: OPENID })
      return {
        ok: false,
        error: 'STOCK_BUSY',
        message: '多人正在同时操作库存，请重新确认收款'
      }
    }
    if (error && error.code) {
      audit('request_failed', {
        action,
        orderId,
        operator: OPENID,
        code: error.code,
        detail: error.detail || null
      })
      return { ok: false, error: error.code, message: error.message, detail: error.detail }
    }
    console.error('[checkout] failed', error)
    return { ok: false, error: 'SERVER', message: '服务暂时不可用，请稍后重试' }
  }
}
