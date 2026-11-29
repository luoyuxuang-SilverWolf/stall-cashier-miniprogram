// 多人版同步：商品/分类由店长上传；库存与订单只允许拉取，不能由同步接口写入。
// 库存写操作统一走 checkout 云函数，避免绕过事务和权限。

const cloud = require('wx-server-sdk')
const versionGate = require('./version-gate')
const memberGuard = require('./member-guard')
const creditCrypto = require('./credit-crypto')
const memberPermissions = require('./member-permissions')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const MAX_BATCH = 50
const MAX_PRICE = 999999
const ORDER_PAGE = 200
const MOVEMENT_PAGE = 500
const RESOURCE_PAGE = 200
const HISTORY_PAGE = 50
const SYNC_LOOKBACK_MS = 60 * 1000

function sharedSettings(settings) {
  const source = settings || {}
  const syncOwnerPaymentQr = source.syncOwnerPaymentQr !== false
  return {
    roundOffRule: String(source.roundOffRule || 'none'),
    syncOwnerPaymentQr,
    payQrWechat: syncOwnerPaymentQr ? String(source.payQrWechat || '').slice(0, 500) : '',
    payQrAlipay: syncOwnerPaymentQr ? String(source.payQrAlipay || '').slice(0, 500) : '',
    allowNegativeStock: false
  }
}

function fail(code, message, detail) {
  const error = new Error(message)
  error.code = code
  if (detail) error.detail = detail
  return error
}

async function getMember(openid) {
  const direct = await getDocumentData(db.collection('members').doc(openid))
  if (direct) return Object.assign({ _id: openid }, direct)
  const result = await db.collection('members').where({ openid }).limit(1).get()
  return result.data[0] || null
}

function requireOwner(member) {
  if (!member || member.role !== 'owner') throw fail('FORBIDDEN', '只有店长可以管理商品和分类')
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

async function assertBusinessReady(reference, shopId, expectedEpoch) {
  const shop = await getDocumentData(reference.collection('shops').doc(shopId))
  if (!shop) throw fail('NO_SHOP', '摊位不存在')
  const businessEpoch = epochOf(shop.businessEpoch)
  if (shop.businessResetting === true) {
    throw fail('DATA_RESETTING', '店长正在清除经营数据，请稍后刷新')
  }
  if (epochOf(expectedEpoch) !== businessEpoch) {
    throw fail('DATA_RESET', '经营数据已经重置，请先同步最新数据', { businessEpoch })
  }
  return shop
}

function text(value, max) {
  return String(value || '').trim().slice(0, max)
}

function resourceId(value, label) {
  const id = text(value, 80)
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw fail('BAD_ID', label + ' ID 不正确')
  return id
}

function resourceDocumentId(shopId, id) {
  return shopId + '__' + id
}

function money(value, nullable) {
  if (nullable && (value === null || value === undefined || value === '')) return null
  const number = Number(value)
  if (!Number.isFinite(number)) throw fail('BAD_PRODUCT', '金额格式不正确')
  const rounded = Math.round(number)
  if (rounded < 0 || rounded > MAX_PRICE) throw fail('BAD_PRODUCT', '金额超出合理范围')
  return rounded
}

function numberInRange(value, min, max, fallback) {
  const number = value === undefined || value === null || value === '' ? fallback : Number(value)
  if (!Number.isFinite(number) || number < min || number > max) {
    throw fail('BAD_PRODUCT', '数值超出合理范围')
  }
  return number
}

function integerInRange(value, min, max, fallback) {
  const number = numberInRange(value, min, max, fallback)
  if (!Number.isInteger(number)) throw fail('BAD_PRODUCT', '当前版本数量只支持整数')
  return number
}

function validateBatch(list, name) {
  if (!Array.isArray(list)) return []
  if (list.length > MAX_BATCH) throw fail('TOO_MANY', name + '一次最多同步 ' + MAX_BATCH + ' 条')
  return list
}

async function upsertProduct(shopId, member, raw, businessEpoch) {
  const id = resourceId(raw && raw.id, '商品')
  const documentId = resourceDocumentId(shopId, id)
  const name = text(raw && raw.name, 40)
  if (!name) throw fail('BAD_PRODUCT', '商品名称不能为空')
  const categoryId = resourceId((raw && raw.categoryId) || 'cat_default', '分类')
  const expectedVersion = Math.max(0, Math.round(Number(raw.version) || 0))
  const cost = money(raw.cost, true)
  const productData = {
    shopId,
    resourceId: id,
    name,
    price: money(raw.price, false),
    cost,
    hasCost: cost !== null,
    unit: text(raw.unit, 10) || '件',
    categoryId,
    stockEnabled: raw.stockEnabled !== false,
    lowStock: integerInRange(raw.lowStock, 0, 9999, 0),
    onShelf: raw.onShelf !== false,
    favorite: !!raw.favorite,
    sort: Math.round(numberInRange(raw.sort, 0, 999999, 0)),
    status: raw.status === 0 ? 0 : 1,
    deleted: false,
    deletedAt: null
  }
  const clientUpdatedAt = Number(raw.updatedAt) || 0

  return db.runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, businessEpoch)
    // 分类与商品都在同一事务中读写。触碰分类版本可以让并发删除与商品写入发生写冲突。
    const categoryDocumentId = resourceDocumentId(shopId, categoryId)
    const category = await getDocumentData(
      transaction.collection('categories').doc(categoryDocumentId)
    )
    if (!category || category.shopId !== shopId || category.deleted === true) {
      throw fail('BAD_CATEGORY', '商品所属分类不存在')
    }

    const current = await getDocumentData(transaction.collection('products').doc(documentId))
    if (current && current.shopId !== shopId) {
      throw fail('FORBIDDEN_RESOURCE', '商品不属于当前摊位')
    }
    const actor = await getDocumentData(transaction.collection('members').doc(member._id))
    if (!actor || actor.shopId !== shopId) throw fail('FORBIDDEN', '成员关系已变化')
    const can = (key) => memberPermissions.allows(actor, key)
    if (!current || current.deleted) {
      if (!can('createProduct')) throw fail('FORBIDDEN', '未开放新建商品权限')
      if (productData.cost !== null && !can('manageCost')) throw fail('FORBIDDEN', '未开放成本修改权限')
      if (!productData.onShelf && !can('manageShelf')) throw fail('FORBIDDEN', '未开放上下架权限')
      if (!productData.stockEnabled && !can('manageTracking')) throw fail('FORBIDDEN', '未开放库存跟踪权限')
    } else {
      const basic = ['name', 'price', 'unit', 'categoryId', 'lowStock', 'favorite', 'sort', 'status']
      if (basic.some((key) => current[key] !== productData[key]) && !can('editProduct')) {
        throw fail('FORBIDDEN', '未开放编辑商品权限')
      }
      if (current.cost !== productData.cost && !can('manageCost')) {
        // 无成本权限的客户端仍可编辑普通字段；保留云端原成本。
        if (productData.cost !== null) throw fail('FORBIDDEN', '未开放成本修改权限')
        productData.cost = current.cost
        productData.hasCost = current.hasCost
      }
      if (current.onShelf !== productData.onShelf && !can('manageShelf')) {
        throw fail('FORBIDDEN', '未开放上下架权限')
      }
      if (current.stockEnabled !== productData.stockEnabled && !can('manageTracking')) {
        throw fail('FORBIDDEN', '未开放库存跟踪权限')
      }
    }

    const currentVersion = current ? Math.max(0, Math.round(Number(current.version) || 0)) : 0
    if (expectedVersion !== currentVersion) {
      throw fail('VERSION_CONFLICT', '商品已被其他设备修改', {
        id,
        serverVersion: currentVersion
      })
    }

    const now = Date.now()
    const nextVersion = currentVersion + 1
    const categoryVersion = Math.max(0, Math.round(Number(category.version) || 0)) + 1
    const data = Object.assign({}, productData, {
      version: nextVersion,
      updatedAt: now,
      createdAt: current ? current.createdAt || now : now
    })
    await transaction.collection('categories').doc(categoryDocumentId).update({
      data: { version: categoryVersion, updatedAt: now, referencedAt: now }
    })
    await transaction.collection('products').doc(documentId).set({ data })
    return {
      id,
      version: nextVersion,
      updatedAt: now,
      clientUpdatedAt,
      categoryId,
      categoryVersion,
      categoryUpdatedAt: now
    }
  })
}

async function upsertCategory(shopId, member, raw, businessEpoch) {
  const id = resourceId(raw && raw.id, '分类')
  const documentId = resourceDocumentId(shopId, id)
  const name = text(raw && raw.name, 20)
  if (!name) throw fail('BAD_CATEGORY', '分类名称不能为空')
  const expectedVersion = Math.max(0, Math.round(Number(raw.version) || 0))
  const categoryData = {
    shopId,
    resourceId: id,
    name,
    sort: Math.round(numberInRange(raw.sort, 0, 9999, 0)),
    deleted: false,
    deletedAt: null
  }
  const clientUpdatedAt = Number(raw.updatedAt) || 0

  return db.runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, businessEpoch)
    const actor = await getDocumentData(transaction.collection('members').doc(member._id))
    if (!actor || actor.shopId !== shopId || !memberPermissions.allows(actor, 'manageCategory')) {
      throw fail('FORBIDDEN', '未开放分类管理权限')
    }
    const current = await getDocumentData(transaction.collection('categories').doc(documentId))
    if (current && current.shopId !== shopId) {
      throw fail('FORBIDDEN_RESOURCE', '分类不属于当前摊位')
    }

    const currentVersion = current ? Math.max(0, Math.round(Number(current.version) || 0)) : 0
    if (expectedVersion !== currentVersion) {
      throw fail('VERSION_CONFLICT', '分类已被其他设备修改', {
        id,
        serverVersion: currentVersion
      })
    }

    const now = Date.now()
    const nextVersion = currentVersion + 1
    await transaction.collection('categories').doc(documentId).set({
      data: Object.assign({}, categoryData, {
        version: nextVersion,
        updatedAt: now,
        createdAt: current ? current.createdAt || now : now
      })
    })
    return { id, version: nextVersion, updatedAt: now, clientUpdatedAt }
  })
}

async function softDelete(collectionName, shopId, member, raw, label, businessEpoch) {
  const id = resourceId(typeof raw === 'string' ? raw : raw && raw.id, label)
  if (collectionName === 'categories' && id === 'cat_default') {
    throw fail('BAD_DELETE', '默认分类不能删除')
  }
  const documentId = resourceDocumentId(shopId, id)
  const expectedVersion = Math.max(0, Math.round(Number(raw && raw.version) || 0))

  return db.runTransaction(async (transaction) => {
    await assertBusinessReady(transaction, shopId, businessEpoch)
    const actor = await getDocumentData(transaction.collection('members').doc(member._id))
    const key = collectionName === 'categories' ? 'manageCategory' : 'deleteProduct'
    if (!actor || actor.shopId !== shopId || !memberPermissions.allows(actor, key)) {
      throw fail('FORBIDDEN', '未开放删除权限')
    }
    const current = await getDocumentData(transaction.collection(collectionName).doc(documentId))
    if (!current) return { id, missing: true }
    if (current.shopId !== shopId) throw fail('FORBIDDEN_RESOURCE', label + '不属于当前摊位')
    if (current.deleted === true) {
      return { id, version: Number(current.version) || 0, alreadyDeleted: true }
    }
    const currentVersion = Math.max(0, Math.round(Number(current.version) || 0))
    if (expectedVersion !== currentVersion) {
      throw fail('VERSION_CONFLICT', label + '已被其他设备修改，未执行删除', {
        id,
        serverVersion: currentVersion
      })
    }

    const now = Date.now()
    const nextVersion = currentVersion + 1
    await transaction.collection(collectionName).doc(documentId).update({
      data: { deleted: true, deletedAt: now, updatedAt: now, version: nextVersion }
    })
    return { id, version: nextVersion, updatedAt: now }
  })
}

async function processItems(list, handler) {
  const ok = []
  const errors = []
  for (const item of list) {
    try {
      ok.push(await handler(item))
    } catch (error) {
      errors.push({
        id: item && item.id ? item.id : typeof item === 'string' ? item : '',
        code: error.code || 'FAILED',
        message: error.message || '同步失败',
        detail: error.detail
      })
    }
  }
  return { ok, errors }
}

async function push(shopId, member, event) {
  const businessEpoch = epochOf(event.businessEpoch)
  await assertBusinessReady(db, shopId, businessEpoch)
  if ((event.logs && event.logs.length) || (event.orders && event.orders.length)) {
    throw fail('UNSUPPORTED_WRITE', '多人版库存和订单不能通过同步接口写入')
  }

  const products = validateBatch(event.products, '商品')
  const categories = validateBatch(event.categories, '分类')
  const deletedProducts = validateBatch(event.deletedProducts || event.deleted, '商品删除')
  const deletedCategories = validateBatch(event.deletedCategories, '分类删除')

  // 先写分类，保证同一批新建分类 + 新建商品时商品外键已存在。
  const categoryResult = await processItems(categories, (item) =>
    upsertCategory(shopId, member, item, businessEpoch)
  )
  const failedCategories = {}
  categoryResult.errors.forEach((error) => {
    if (error.id) failedCategories[error.id] = true
  })
  const productResult = await processItems(products, (item) => {
    const categoryId = String((item && item.categoryId) || 'cat_default')
    if (failedCategories[categoryId]) {
      throw fail('CATEGORY_SYNC_FAILED', '商品所属分类同步失败，未写入商品')
    }
    return upsertProduct(shopId, member, item, businessEpoch)
  })
  return {
    products: productResult,
    categories: categoryResult,
    deletedProducts: await processItems(deletedProducts, (item) =>
      softDelete('products', shopId, member, item, '商品', businessEpoch)
    ),
    deletedCategories: await processItems(deletedCategories, (item) =>
      softDelete('categories', shopId, member, item, '分类', businessEpoch)
    )
  }
}

function cursorOf(value) {
  if (!value || typeof value !== 'object') return null
  const at = Number(value.at)
  const id = String(value.id || '')
  return Number.isSafeInteger(at) && at >= 0 && id && id.length <= 200
    ? { at, id }
    : null
}

function pageCondition(shopId, field, since, through, cursor, extra) {
  const base = Object.assign({ shopId }, extra || {})
  if (!cursor) return Object.assign(base, { [field]: _.and(_.gt(since), _.lte(through)) })
  // 同一毫秒的记录用 _id 继续分页，不回退时间戳，也不会重复第一页。
  return _.or([
    Object.assign({}, base, { [field]: _.and(_.gt(cursor.at), _.lte(through)) }),
    Object.assign({}, base, { [field]: cursor.at, _id: _.gt(cursor.id) })
  ])
}

function nextCursor(page, field) {
  if (!page.length) return null
  const last = page[page.length - 1]
  return { at: Number(last[field]) || 0, id: String(last._id || '') }
}

function publicSnap(snap) {
  return {
    goodsId: snap.goodsId,
    qty: snap.qty,
    value: snap.value,
    costKnown: snap.costKnown
  }
}

function visibleCost(member) {
  return memberPermissions.allows(member, 'viewCost') ||
    memberPermissions.allows(member, 'manageCost')
}

function withoutCost(value) {
  if (Array.isArray(value)) return value.map(withoutCost)
  if (!value || typeof value !== 'object') return value
  const result = {}
  Object.keys(value).forEach((key) => {
    if (/cost|profit|margin|stockValue|inventoryValue|^unitPrice$|^valueDelta$|^beforeValue$|^afterValue$/i.test(key)) return
    if (key === 'value' && (Object.prototype.hasOwnProperty.call(value, 'costKnown') ||
      Object.prototype.hasOwnProperty.call(value, 'qtyDelta'))) return
    result[key] = withoutCost(value[key])
  })
  return result
}

function publicOrder(order, member) {
  const result = creditCrypto.publicOrder(order)
  return visibleCost(member) ? result : withoutCost(result)
}

function publicMovement(outbox, member, openid) {
  if (!memberPermissions.allows(member, 'viewMovements')) return null
  if (member.role !== 'owner' &&
      (outbox.action === 'sale' || outbox.action === 'void') &&
      outbox.operator !== openid) return null
  const ownOrOwner = member.role === 'owner' || outbox.operator === openid
  return {
    _id: outbox._id,
    action: outbox.action,
    businessId: ownOrOwner ? outbox.businessId : '',
    events: visibleCost(member) ? outbox.events : withoutCost(outbox.events),
    createdAt: outbox.createdAt,
    operator: ownOrOwner ? outbox.operator : '',
    operatorName: ownOrOwner ? outbox.operatorName || '' : ''
  }
}

async function pullOrders(shopId, member, openid, since, highWater, cursor) {
  const condition = pageCondition(shopId, 'updatedAt', since, highWater, cursor,
    member.role === 'owner' ? null : { operator: openid })
  // 店员只同步自己的订单；店长同步全店订单。
  const result = await db
    .collection('orders')
    .where(condition)
    .orderBy('updatedAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(ORDER_PAGE)
    .get()
  const page = result.data || []
  // 待付款订单只是库存锁，不进入账本和报表。
  const orders = page.filter(
    (order) =>
      order.status !== 'pending_payment' &&
      order.status !== 'hold_cancelled' &&
      order.status !== 'hold_expired'
  ).map((order) => publicOrder(order, member))
  const last = page.length ? Number(page[page.length - 1].updatedAt) || since : highWater
  return {
    orders,
    hasMore: page.length === ORDER_PAGE,
    cursor: nextCursor(page, 'updatedAt'),
    // 仅供尚未升级的客户端兼容；新版客户端使用 (updatedAt, _id) 复合游标。
    nextSince: page.length === ORDER_PAGE ? Math.max(since, last - 1) : highWater
  }
}

async function pullMovements(shopId, member, openid, since, highWater, cursor) {
  const result = await db
    .collection('stock_outbox')
    .where(pageCondition(shopId, 'createdAt', since, highWater, cursor))
    .orderBy('createdAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(MOVEMENT_PAGE)
    .get()
  const page = result.data || []
  const movements = page.map((item) => publicMovement(item, member, openid)).filter(Boolean)
  const last = page.length
    ? Number(page[page.length - 1].createdAt) || since
    : highWater
  return {
    movements,
    hasMore: page.length === MOVEMENT_PAGE,
    cursor: nextCursor(page, 'createdAt'),
    nextSince: page.length === MOVEMENT_PAGE ? Math.max(since, last - 1) : highWater
  }
}

async function pullResources(collectionName, shopId, cursor) {
  const condition = cursor ? { shopId, _id: _.gt(cursor) } : { shopId }
  const result = await db.collection(collectionName)
    .where(condition)
    .orderBy('_id', 'asc')
    .limit(RESOURCE_PAGE)
    .get()
  const page = result.data || []
  return {
    rows: page,
    hasMore: page.length === RESOURCE_PAGE,
    cursor: page.length ? String(page[page.length - 1]._id || '') : cursor
  }
}

async function orderHistory(shopId, member, openid, event) {
  const from = Math.max(0, Math.round(Number(event.from) || 0))
  const to = Math.round(Number(event.to) || Date.now() + 1)
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from || to > Date.now() + 86400000) {
    throw fail('BAD_RANGE', '订单时间范围不正确')
  }
  const source = event.cursor || null
  const cursor = source && Number.isSafeInteger(Number(source.at)) &&
    String(source.id || '').length > 0 && String(source.id || '').length <= 200
    ? { at: Number(source.at), id: String(source.id) } : null
  if (source && (!cursor || cursor.at < from || cursor.at >= to)) {
    throw fail('BAD_CURSOR', '历史订单游标不正确')
  }
  const base = { shopId }
  if (member.role !== 'owner') base.operator = openid
  const condition = cursor ? _.or([
    Object.assign({}, base, { createdAt: _.and(_.gte(from), _.lt(cursor.at)) }),
    Object.assign({}, base, { createdAt: cursor.at, _id: _.lt(cursor.id) })
  ]) : Object.assign(base, { createdAt: _.and(_.gte(from), _.lt(to)) })
  const result = await db.collection('orders').where(condition)
    .orderBy('createdAt', 'desc').orderBy('_id', 'desc')
    .limit(HISTORY_PAGE).get()
  const page = result.data || []
  const shop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!shop || shop.businessResetting === true) throw fail('DATA_RESETTING', '经营数据正在清除，请稍后刷新')
  if (epochOf(event.businessEpoch) !== epochOf(shop.businessEpoch)) {
    throw fail('DATA_RESET', '经营数据已经重置，请先同步最新数据', {
      businessEpoch: epochOf(shop.businessEpoch)
    })
  }
  return {
    orders: page.filter((order) => order.status === 'paid' || order.status === 'void')
      .map((order) => publicOrder(order, member)),
    hasMore: page.length === HISTORY_PAGE,
    cursor: nextCursor(page, 'createdAt')
  }
}

async function orderDetail(shopId, member, openid, event) {
  const orderId = String(event.orderId || '')
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(orderId)) throw fail('BAD_ID', '订单号不正确')
  const order = await getDocumentData(db.collection('orders').doc(shopId + '__' + orderId))
  if (!order || order.shopId !== shopId ||
      (order.status !== 'paid' && order.status !== 'void')) {
    throw fail('NO_ORDER', '订单不存在')
  }
  if (member.role !== 'owner' && order.operator !== openid) {
    throw fail('FORBIDDEN', '只能查看自己的订单')
  }
  return publicOrder(order, member)
}

async function movementHistory(shopId, member, openid, event) {
  if (!memberPermissions.allows(member, 'viewMovements')) throw fail('FORBIDDEN', '未开放库存流水权限')
  const source = event.cursor || null
  const cursor = source && Number.isSafeInteger(Number(source.at)) &&
    String(source.id || '').length > 0 && String(source.id || '').length <= 200
    ? { at: Number(source.at), id: String(source.id) } : null
  if (source && !cursor) throw fail('BAD_CURSOR', '库存流水游标不正确')
  const condition = cursor ? _.or([
    { shopId, createdAt: _.lt(cursor.at) },
    { shopId, createdAt: cursor.at, _id: _.lt(cursor.id) }
  ]) : { shopId }
  const result = await db.collection('stock_outbox').where(condition)
    .orderBy('createdAt', 'desc').orderBy('_id', 'desc')
    .limit(HISTORY_PAGE).get()
  const page = result.data || []
  const shop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!shop || shop.businessResetting === true) throw fail('DATA_RESETTING', '经营数据正在清除，请稍后刷新')
  if (epochOf(event.businessEpoch) !== epochOf(shop.businessEpoch)) {
    throw fail('DATA_RESET', '经营数据已经重置，请先同步最新数据', {
      businessEpoch: epochOf(shop.businessEpoch)
    })
  }
  return { movements: page.map((row) => publicMovement(row, member, openid)).filter(Boolean),
    hasMore: page.length === HISTORY_PAGE, cursor: nextCursor(page, 'createdAt') }
}

async function pull(shopId, member, openid, since, clientBusinessEpoch, event) {
  const modern = Number(event.syncCursorVersion) === 2
  const resourcePaging = Number(event.syncCursorVersion) === 3
  const cursorProtocol = modern || resourcePaging
  const now = Date.now()
  const suppliedThrough = Number(event.through)
  const highWater = cursorProtocol && Number.isSafeInteger(suppliedThrough) &&
    suppliedThrough > 0 && suppliedThrough <= now
    ? suppliedThrough : now
  const shop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!shop) throw fail('NO_SHOP', '摊位不存在')
  if (shop.businessResetting === true) {
    throw fail('DATA_RESETTING', '店长正在清除经营数据，请稍后刷新')
  }
  const businessEpoch = epochOf(shop.businessEpoch)
  const resetRequired = epochOf(clientBusinessEpoch) !== businessEpoch
  const through = resetRequired ? now : highWater
  const effectiveSince = resetRequired ? 0 : since
  const orderCursor = cursorProtocol && !resetRequired ? cursorOf(event.orderCursor) : null
  const movementCursor = cursorProtocol && !resetRequired ? cursorOf(event.movementCursor) : null
  const orderDone = cursorProtocol && !resetRequired && event.orderDone === true
  const movementDone = cursorProtocol && !resetRequired && event.movementDone === true
  if (cursorProtocol && (effectiveSince > through ||
      (event.orderCursor && !orderCursor && !resetRequired) ||
      (event.movementCursor && !movementCursor && !resetRequired) ||
      (orderCursor && (orderCursor.at <= effectiveSince || orderCursor.at > through)) ||
      (movementCursor && (movementCursor.at <= effectiveSince || movementCursor.at > through)))) {
    throw fail('BAD_CURSOR', '同步游标不正确，请重新同步')
  }
  const resourceNames = ['stock_snap', 'products', 'categories']
  const resourcePages = {}
  for (const name of resourceNames) {
    const cursor = resourcePaging && !resetRequired ? String((event.resourceCursors || {})[name] || '') : ''
    const done = resourcePaging && !resetRequired && !!(event.resourceDone || {})[name]
    if (cursor && (cursor.length > 200 || !/^[A-Za-z0-9_-]+$/.test(cursor))) {
      throw fail('BAD_CURSOR', '资源同步游标不正确，请重新同步')
    }
    resourcePages[name] = done
      ? { rows: [], hasMore: false, cursor }
      : await pullResources(name, shopId, cursor)
  }
  const orderPage = orderDone ? { orders: [], hasMore: false, cursor: orderCursor, nextSince: through } :
    await pullOrders(shopId, member, openid, effectiveSince, through, orderCursor)
  const movementPage = movementDone ? { movements: [], hasMore: false, cursor: movementCursor, nextSince: through } :
    await pullMovements(shopId, member, openid, effectiveSince, through, movementCursor)
  // 拉取跨多个集合；若中途清除或解散摊位，不能返回混合代次的数据。
  const latestShop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!latestShop) throw fail('NO_SHOP', '摊位不存在')
  if (latestShop.businessResetting === true) {
    throw fail('DATA_RESETTING', '店长正在清除经营数据，请稍后刷新')
  }
  if (epochOf(latestShop.businessEpoch) !== businessEpoch) {
    throw fail('DATA_RESET', '经营数据已经重置，请先同步最新数据', {
      businessEpoch: epochOf(latestShop.businessEpoch)
    })
  }

  return {
    serverTime: through,
    businessEpoch,
    resetRequired,
    nextSince: Math.min(orderPage.nextSince, movementPage.nextSince),
    hasMore: orderPage.hasMore || movementPage.hasMore ||
      resourceNames.some((name) => resourcePages[name].hasMore),
    syncCursorVersion: resourcePaging ? 3 : modern ? 2 : 1,
    through,
    orderCursor: orderPage.cursor,
    movementCursor: movementPage.cursor,
    orderDone: !orderPage.hasMore,
    movementDone: !movementPage.hasMore,
    resourceCursors: Object.fromEntries(resourceNames.map((name) => [name, resourcePages[name].cursor])),
    resourceDone: Object.fromEntries(resourceNames.map((name) => [name, !resourcePages[name].hasMore])),
    syncLookbackMs: SYNC_LOOKBACK_MS,
    snaps: resourcePages.stock_snap.rows.map((snap) => visibleCost(member)
      ? publicSnap(snap) : { goodsId: snap.goodsId, qty: snap.qty, value: 0, costKnown: false }),
    products: resourcePages.products.rows.map((row) => visibleCost(member)
      ? row : withoutCost(row)),
    categories: resourcePages.categories.rows,
    orders: orderPage.orders,
    movements: movementPage.movements,
    shop: shop
      ? {
          name: shop.name || '我的摊位',
          businessEpoch,
          settings: sharedSettings(shop.settings)
        }
      : null,
    role: member.role || 'staff',
    permissions: memberPermissions.normalize(member.permissions)
  }
}

exports.main = async (event) => {
  event = event || {}
  const { OPENID } = cloud.getWXContext()

  try {
    await versionGate.assertClientVersion(db, event)
    const member = await getMember(OPENID)
    if (!member) return { ok: false, error: 'NO_SHOP', message: '还没绑定摊位' }
    await memberGuard.assertAllowed(db, member)

    const action = event.action || 'pull'
    if (action === 'orderHistory') {
      return { ok: true, data: await orderHistory(member.shopId, member, OPENID, event) }
    }
    if (action === 'orderDetail') {
      return { ok: true, data: await orderDetail(member.shopId, member, OPENID, event) }
    }
    if (action === 'movementHistory') {
      return { ok: true, data: await movementHistory(member.shopId, member, OPENID, event) }
    }
    if (action === 'push') {
      return { ok: true, data: await push(member.shopId, member, event) }
    }
    if (action === 'pull' || action === 'bootstrap') {
      const since = action === 'bootstrap' ? 0 : Math.max(0, Number(event.since) || 0)
      return {
        ok: true,
        data: await pull(member.shopId, member, OPENID, since, event.businessEpoch, event)
      }
    }
    return { ok: false, error: 'BAD_ACTION', message: '未知操作' }
  } catch (error) {
    if (error && error.code) {
      return { ok: false, error: error.code, message: error.message, detail: error.detail }
    }
    console.error('[sync] failed', error)
    return { ok: false, error: 'SERVER', message: '同步服务暂时不可用' }
  }
}
