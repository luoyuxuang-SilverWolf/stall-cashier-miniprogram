// 多人版同步引擎。
// 商品/分类由店长推送；订单与库存只能从服务端拉取，本地只是缓存。

const cloud = require('./cloud')
const store = require('./store')
const auth = require('./auth')

const PULL_INTERVAL = 10000
const HOLD_MAINTENANCE_INTERVAL = 5 * 60 * 1000
const MAX_PULL_PAGES = 5
const MAX_PUSH_ROUNDS = 5
// CloudBase 事务可能在写入时间戳后才提交；下轮重叠读取并按 ID 合并。
const SYNC_LOOKBACK_MS = 60 * 1000

let timer = null
let running = false
let pushing = false
let pulling = false
let lastPullAt = 0
let pullCycle = null
let activePush = null
let activePull = null
let activeMaintenance = null
let lastMaintenanceAttemptAt = 0
let lastMaintenanceShopId = ''
let generation = 0
let pullToken = 0
let resetNoticeEpoch = 0
let membershipNoticeShopId = ''

const stats = {
  lastSyncAt: 0,
  lastError: '',
  lastMaintenanceAt: 0,
  lastMaintenanceError: '',
  lastMaintenanceResult: null,
  pushedProducts: 0,
  pushedCategories: 0
}

function handleMembershipError(error) {
  if (!error || error.code !== 'NO_SHOP') return false
  const previousShopId = cloud.getShopId()
  // 当前仍在多人版时，先清空该摊位的本地缓存，再切回独立的单人版数据。
  if (store.getMode() === 'team') store.resetAll()
  cloud.setShopId('')
  auth.saveProfile({ role: '', nameIssue: '' })
  stop()
  resetCursor()
  if (store.getMode() === 'team') store.setMode('single')
  if (
    previousShopId &&
    previousShopId !== membershipNoticeShopId &&
    typeof wx !== 'undefined' &&
    typeof wx.showModal === 'function'
  ) {
    membershipNoticeShopId = previousShopId
    setTimeout(() => {
      wx.showModal({
        title: '已退出多人收银',
        content:
          '原摊位已解散，或店长已将你移出。该摊位在本机的商品、订单、库存、流水、购物车和挂单缓存已清除，现已返回单人版。',
        confirmText: '我知道了',
        showCancel: false,
        success() {
          if (typeof wx.switchTab === 'function') {
            wx.switchTab({ url: '/pages/mine/index' })
          }
        }
      })
    }, 100)
  }
  return true
}

function handleNameConflict(error) {
  if (!error || error.code !== 'NAME_CONFLICT') return false
  const message = String(error.message || '称呼重复或格式不正确，请先修改称呼')
  auth.saveProfile({ name: '', role: '', nameIssue: message })
  stop()
  if (store.getMode() === 'team') store.setMode('single')
  if (typeof wx !== 'undefined' && typeof wx.showModal === 'function') {
    wx.showModal({
      title: '称呼重复，已退出多人版',
      content: message + '。修改后才能重新进入多人收银模式。',
      confirmText: '去修改',
      showCancel: false,
      success() {
        if (typeof wx.navigateTo === 'function') wx.navigateTo({ url: '/pages/login/index' })
      }
    })
  }
  return true
}

function ready() {
  return (
    store.getMode() === 'team' &&
    cloud.enabled() &&
    !!cloud.getShopId() &&
    !auth.getProfile().nameIssue
  )
}

function status() {
  return {
    ready: ready(),
    lastSyncAt: stats.lastSyncAt,
    lastError: stats.lastError,
    lastMaintenanceAt: stats.lastMaintenanceAt,
    lastMaintenanceError: stats.lastMaintenanceError,
    lastMaintenanceResult: stats.lastMaintenanceResult,
    pushedProducts: stats.pushedProducts,
    pushedCategories: stats.pushedCategories
  }
}

function collect() {
  const state = store.getState()
  return {
    products: state.goods.filter((item) => item.dirty).slice(0, 50),
    categories: state.categories.filter((item) => item.dirty).slice(0, 50),
    deletedProducts: (state.tombstones || []).slice(0, 50),
    deletedCategories: (state.categoryTombstones || []).slice(0, 50)
  }
}

function hasWork(batch) {
  return (
    batch.products.length ||
    batch.categories.length ||
    batch.deletedProducts.length ||
    batch.deletedCategories.length
  )
}

function successfulIds(section) {
  return section && Array.isArray(section.ok) ? section.ok.map((item) => item.id) : []
}

function collectErrors(data) {
  const messages = []
  ;['products', 'categories', 'deletedProducts', 'deletedCategories'].forEach((key) => {
    const errors = data && data[key] && data[key].errors
    if (!Array.isArray(errors)) return
    errors.forEach((error) => messages.push(error.message || error.code || '同步失败'))
  })
  return messages
}

function applyCategoryTouches(productAcks) {
  if (!Array.isArray(productAcks) || !productAcks.length) return
  const touches = {}
  productAcks.forEach((ack) => {
    if (!ack || !ack.categoryId) return
    const version = Number(ack.categoryVersion) || 0
    if (!touches[ack.categoryId] || version > touches[ack.categoryId].version) {
      touches[ack.categoryId] = {
        version,
        updatedAt: Number(ack.categoryUpdatedAt) || 0
      }
    }
  })

  let changed = false
  const state = store.getState()
  state.categories.forEach((category) => {
    const touch = touches[category.id]
    if (!touch || touch.version <= (Number(category.version) || 0)) return
    category.version = touch.version
    // 本地又改过的分类要保留客户端 updatedAt，以便下轮正确判断是否可清脏。
    if (!category.dirty) category.updatedAt = touch.updatedAt || category.updatedAt
    changed = true
  })
  if (changed) store.flush()
}

async function doPushOnce() {
  if (!ready()) return false
  const runGeneration = generation
  const boundShopId = cloud.getShopId()

  pushing = true
  try {
    for (let round = 0; round < MAX_PUSH_ROUNDS; round++) {
      const batch = collect()
      if (!hasWork(batch)) return true
      const data = await cloud.call('sync', Object.assign({ action: 'push' }, batch))
      if (
        runGeneration !== generation ||
        !ready() ||
        cloud.getShopId() !== boundShopId
      ) {
        return false
      }
      const productAcks = (data.products && data.products.ok) || []
      const categoryAcks = (data.categories && data.categories.ok) || []
      store.applySyncAcks('goods', productAcks)
      store.applySyncAcks('categories', categoryAcks)
      applyCategoryTouches(productAcks)
      store.markSyncErrors('goods', (data.products && data.products.errors) || [])
      store.markSyncErrors('categories', (data.categories && data.categories.errors) || [])
      store.clearTombstones(successfulIds(data.deletedProducts), 'products')
      store.clearTombstones(successfulIds(data.deletedCategories), 'categories')

      stats.pushedProducts += productAcks.length
      stats.pushedCategories += categoryAcks.length
      const errors = collectErrors(data)
      stats.lastError = errors.length ? errors[0] : ''
      stats.lastSyncAt = Date.now()
      if (errors.length) return false
    }
    return !hasWork(collect())
  } catch (error) {
    stats.lastError = String((error && error.message) || error)
    if (!handleMembershipError(error)) handleNameConflict(error)
    return false
  } finally {
    pushing = false
  }
}

function pushOnce() {
  if (activePush) return activePush
  const task = doPushOnce()
  activePush = task
  task.then(
    () => {
      if (activePush === task) activePush = null
    },
    () => {
      if (activePush === task) activePush = null
    }
  )
  return task
}

function mapProduct(product) {
  return {
    id: product.resourceId || product._id,
    name: product.name || '',
    price: product.price || 0,
    cost: product.cost === null || product.cost === undefined ? null : product.cost,
    hasCost: !!product.hasCost,
    inventoryCostKnown: false,
    unit: product.unit || '件',
    categoryId: product.categoryId || 'cat_default',
    stock: 0,
    stockValue: 0,
    stockEnabled: product.stockEnabled !== false,
    lowStock: product.lowStock || 0,
    onShelf: product.onShelf !== false,
    favorite: !!product.favorite,
    sort: product.sort || 0,
    status: product.status === 0 ? 0 : 1,
    version: Number(product.version) || 0,
    dirty: false,
    syncError: '',
    updatedAt: product.updatedAt || 0,
    createdAt: product.createdAt || product.updatedAt || Date.now()
  }
}

function remoteResourceId(item) {
  return item.resourceId || item._id
}

function mapOrder(order) {
  return {
    id: order.clientOrderId || order._id,
    schemaVersion: order.schemaVersion || 1,
    no: order.orderNo || '',
    items: order.items || [],
    itemCount: order.itemCount || 0,
    originalAmount: order.originalAmount || 0,
    itemDiscount: order.itemDiscount || 0,
    orderDiscount: order.orderDiscount || 0,
    roundOff: order.roundOff || 0,
    receivable: order.receivable || 0,
    paidAmount: order.paidAmount || 0,
    changeAmount: order.changeAmount === undefined ? null : order.changeAmount,
    costTotal: order.costTotal === undefined ? null : order.costTotal,
    profit: order.profit === undefined ? null : order.profit,
    payMethod: order.payMethod || '',
    creditName: order.creditName || '',
    creditPhone: order.creditPhone || '',
    settled: !!order.settled,
    settledAt: order.settledAt || null,
    remark: order.remark || '',
    status: order.status || 'paid',
    createdAt: order.createdAt || 0,
    updatedAt: order.updatedAt || order.createdAt || 0,
    voidedAt: order.voidedAt || null,
    voidReason: order.voidReason || '',
    operator: order.operator || '',
    operatorName: order.operatorName || '',
    synced: true
  }
}

function mergeProducts(list) {
  const state = store.getState()
  const byId = {}
  state.goods.forEach((item) => {
    byId[item.id] = item
  })
  let changed = false

  list.forEach((product) => {
    const productId = remoteResourceId(product)
    const local = byId[productId]
    const serverVersion = Number(product.version) || 0
    if (product.deleted === true) {
      if (local && !local.dirty && serverVersion >= (Number(local.version) || 0)) {
        state.goods = state.goods.filter((item) => item.id !== productId)
        state.cart.items = state.cart.items.filter((item) => item.goodsId !== productId)
        state.hangs.forEach((hang) => {
          hang.items = hang.items.filter((item) => item.goodsId !== productId)
        })
        changed = true
      }
      return
    }

    if (!local) {
      const tombstone = (state.tombstones || []).filter(
        (item) => (item.id || item) === productId
      )[0]
      if (tombstone) {
        if (serverVersion <= (Number(tombstone.version) || 0)) return
        state.tombstones = state.tombstones.filter((item) => (item.id || item) !== productId)
      }
      const restored = mapProduct(product)
      if (tombstone) restored.syncError = '删除失败：商品已被其他设备修改，请确认后重试'
      state.goods.push(restored)
      changed = true
      return
    }
    if (local.dirty) {
      if (serverVersion > (Number(local.version) || 0)) local.syncError = '商品已被其他设备修改'
      return
    }
    if (serverVersion < (Number(local.version) || 0)) return
    if (serverVersion === (Number(local.version) || 0) && (product.updatedAt || 0) <= (local.updatedAt || 0)) {
      return
    }
    const stock = local.stock
    const stockValue = local.stockValue
    const inventoryCostKnown = local.inventoryCostKnown
    Object.assign(local, mapProduct(product), { stock, stockValue, inventoryCostKnown })
    changed = true
  })
  return changed
}

function mergeCategories(list) {
  const state = store.getState()
  const byId = {}
  state.categories.forEach((item) => {
    byId[item.id] = item
  })
  let changed = false

  list.forEach((category) => {
    const categoryId = remoteResourceId(category)
    const local = byId[categoryId]
    const version = Number(category.version) || 0
    if (category.deleted === true) {
      if (local && !local.dirty && version >= (Number(local.version) || 0)) {
        state.categories = state.categories.filter((item) => item.id !== categoryId)
        state.goods.forEach((goods) => {
          if (goods.categoryId === categoryId) goods.categoryId = 'cat_default'
        })
        changed = true
      }
      return
    }

    if (!local) {
      const tombstone = (state.categoryTombstones || []).filter(
        (item) => (item.id || item) === categoryId
      )[0]
      if (tombstone) {
        if (version <= (Number(tombstone.version) || 0)) return
        state.categoryTombstones = state.categoryTombstones.filter(
          (item) => (item.id || item) !== categoryId
        )
      }
      state.categories.push({
        id: categoryId,
        name: category.name || '',
        sort: category.sort || 0,
        version,
        updatedAt: category.updatedAt || 0,
        dirty: false,
        syncError: tombstone ? '删除失败：分类已被其他设备修改，请确认后重试' : ''
      })
      changed = true
      return
    }
    if (local.dirty) {
      if (version > (Number(local.version) || 0)) local.syncError = '分类已被其他设备修改'
      return
    }
    if (version < (Number(local.version) || 0)) return
    if (local.name !== category.name || local.sort !== category.sort || local.version !== version) {
      Object.assign(local, {
        name: category.name || '',
        sort: category.sort || 0,
        version,
        updatedAt: category.updatedAt || 0,
        dirty: false,
        syncError: ''
      })
      changed = true
    }
  })
  if (changed) state.categories.sort((a, b) => (a.sort || 0) - (b.sort || 0))
  return changed
}

function mergeSnaps(snaps, pending) {
  const state = store.getState()
  snaps.forEach((snap) => {
    pending[snap.goodsId] = snap
  })
  let changed = false
  state.goods.forEach((goods) => {
    const snap = pending[goods.id]
    if (!snap) return
    const qty = Math.round(Number(snap.qty) || 0)
    const value = Math.max(0, Math.round(Number(snap.value) || 0))
    const costKnown = snap.costKnown !== undefined ? !!snap.costKnown : !!goods.hasCost
    if (
      goods.stock !== qty ||
      goods.stockValue !== value ||
      goods.inventoryCostKnown !== costKnown
    ) {
      goods.stock = qty
      goods.stockValue = value
      goods.inventoryCostKnown = costKnown
      changed = true
    }
    delete pending[goods.id]
  })
  return changed
}

function mergeOrders(list) {
  const state = store.getState()
  const byId = {}
  state.orders.forEach((order) => {
    byId[order.id] = order
  })
  let changed = false
  list.forEach((remote) => {
    const mapped = mapOrder(remote)
    const local = byId[mapped.id]
    if (!local) {
      state.orders.push(mapped)
      changed = true
      return
    }
    if ((mapped.updatedAt || 0) >= (local.updatedAt || local.createdAt || 0)) {
      Object.assign(local, mapped)
      changed = true
    }
  })
  if (changed) {
    state.orders.sort((a, b) => b.createdAt - a.createdAt)
    if (state.orders.length > 1000) state.orders.length = 1000
  }
  return changed
}

function mergeMovements(outboxes) {
  const state = store.getState()
  const existing = {}
  state.logs.forEach((log) => {
    existing[log.id] = true
  })
  let changed = false
  outboxes.forEach((outbox) => {
    ;(outbox.events || []).forEach((event, index) => {
      const id = String(outbox._id || outbox.businessId || 'movement') + '_' + index
      if (existing[id]) return
      existing[id] = true
      state.logs.push({
        id,
        goodsId: event.goodsId || '',
        name: event.name || '',
        type: event.type || outbox.action || 'adjust',
        delta: Number(event.qtyDelta) || 0,
        before: Number(event.beforeQty) || 0,
        after: Number(event.afterQty) || 0,
        unitCost:
          event.unitPrice !== undefined
            ? event.unitPrice
            : event.qtyDelta
            ? Math.round(Math.abs(Number(event.valueDelta) || 0) / Math.abs(event.qtyDelta))
            : null,
        amount: Number(event.valueDelta) || 0,
        orderId:
          outbox.action === 'sale' || outbox.action === 'void' ? outbox.businessId || '' : '',
        remark: event.remark || '',
        createdAt: Number(outbox.createdAt) || 0,
        operator: outbox.operator || '',
        operatorName: outbox.operatorName || '',
        synced: true
      })
      changed = true
    })
  })
  if (changed) {
    state.logs.sort((a, b) => b.createdAt - a.createdAt)
    if (state.logs.length > 800) state.logs.length = 800
  }
  return changed
}

function mergeShop(remote) {
  if (!remote || typeof remote !== 'object') return false
  const state = store.getState()
  let changed = false
  if (remote.name && state.shop.name !== remote.name) {
    state.shop.name = remote.name
    changed = true
  }
  const businessEpoch = Math.max(0, Math.round(Number(remote.businessEpoch) || 0))
  if (state.shop.businessEpoch !== businessEpoch) {
    state.shop.businessEpoch = businessEpoch
    changed = true
  }
  const settings = remote.settings || {}
  ;['roundOffRule', 'syncOwnerPaymentQr', 'payQrWechat', 'payQrAlipay'].forEach((key) => {
    if (settings[key] !== undefined && state.shop.settings[key] !== settings[key]) {
      state.shop.settings[key] = settings[key]
      changed = true
    }
  })
  if (state.shop.settings.allowNegativeStock !== false) {
    state.shop.settings.allowNegativeStock = false
    changed = true
  }
  return changed
}

function applyPull(data, cycle) {
  let changed = false
  let resetApplied = false
  const remoteBusinessEpoch = Math.max(0, Math.round(Number(data.businessEpoch) || 0))
  const localBusinessEpoch = Math.max(
    0,
    Math.round(Number(store.getState().shop.businessEpoch) || 0)
  )
  if (data.resetRequired || remoteBusinessEpoch > localBusinessEpoch) {
    store.resetBusinessData({
      businessEpoch: remoteBusinessEpoch,
      shop: data.shop || {},
      resetAt: Number(data.serverTime) || Date.now()
    })
    lastPullAt = 0
    changed = true
    resetApplied = true
    cycle.pendingSnaps = Object.create(null)
  }
  if (data.role) {
    const previous = auth.getProfile()
    const beforeCost = previous.role === 'owner' || previous.permissions.viewCost ||
      previous.permissions.manageCost
    const nextPermissions = require('./member-permissions').normalize(data.permissions)
    const afterCost = data.role === 'owner' || nextPermissions.viewCost ||
      nextPermissions.manageCost
    const beforeMovements = previous.role === 'owner' || previous.permissions.viewMovements
    const afterMovements = data.role === 'owner' || nextPermissions.viewMovements
    auth.saveProfile({ role: data.role, permissions: data.permissions })
    if (beforeCost && !afterCost) {
      const state = store.getState()
      state.goods.forEach((goods) => {
        goods.cost = null
        goods.hasCost = false
        goods.stockValue = 0
        goods.inventoryCostKnown = false
      })
      state.orders.forEach((order) => {
        order.costTotal = null
        order.profit = null
        ;(order.items || []).forEach((item) => {
          ;['unitCost', 'lineCost', 'inventoryCost', 'lineProfit'].forEach((key) => {
            item[key] = null
          })
        })
      })
      state.logs.forEach((log) => {
        log.amount = null
        log.unitCost = null
      })
      changed = true
    }
    if (beforeMovements && !afterMovements) {
      store.getState().logs = []
      changed = true
    }
    if ((!beforeCost && afterCost) || (!beforeMovements && afterMovements)) {
      cycle.forceBootstrapNext = true
    }
  }
  if (Array.isArray(data.products)) changed = mergeProducts(data.products) || changed
  if (Array.isArray(data.categories)) changed = mergeCategories(data.categories) || changed
  changed = mergeSnaps(Array.isArray(data.snaps) ? data.snaps : [], cycle.pendingSnaps) || changed
  if (Array.isArray(data.orders)) changed = mergeOrders(data.orders) || changed
  if (Array.isArray(data.movements)) changed = mergeMovements(data.movements) || changed
  if (data.shop) changed = mergeShop(data.shop) || changed
  if (changed) {
    store.flush()
    store.notify()
  }
  return resetApplied
}

function notifyBusinessReset(businessEpoch) {
  const epoch = Math.max(0, Math.round(Number(businessEpoch) || 0))
  if (!epoch || epoch <= resetNoticeEpoch || typeof wx === 'undefined') return
  resetNoticeEpoch = epoch
  if (typeof wx.showModal !== 'function') return
  wx.showModal({
    title: '经营数据已清除',
    content: '店长已清除全部经营数据，这台设备上的旧商品、订单、库存流水、购物车和挂单也已清空。',
    showCancel: false,
    success() {
      if (typeof wx.switchTab === 'function') wx.switchTab({ url: '/pages/cashier/index' })
    }
  })
}

async function doPullOnce() {
  if (!ready()) return
  const runGeneration = generation
  const boundShopId = cloud.getShopId()
  const token = ++pullToken
  pulling = true
  try {
    let pages = 0
    if (!pullCycle) {
      pullCycle = {
        since: lastPullAt ? Math.max(0, lastPullAt - SYNC_LOOKBACK_MS) : 0,
        through: 0,
        orderCursor: null,
        movementCursor: null,
        orderDone: false,
        movementDone: false,
        resourceCursors: {},
        resourceDone: {},
        // 商品和库存快照独立分页，先到的快照要等对应商品到达。
        pendingSnaps: Object.create(null)
      }
    }
    while (pullCycle && pages < MAX_PULL_PAGES && ready()) {
      const cycle = pullCycle
      const action = cycle.since || cycle.through ? 'pull' : 'bootstrap'
      const data = await cloud.call('sync', {
        action,
        since: cycle.since,
        syncCursorVersion: 3,
        through: cycle.through || undefined,
        orderCursor: cycle.orderCursor,
        movementCursor: cycle.movementCursor,
        orderDone: cycle.orderDone,
        movementDone: cycle.movementDone,
        resourceCursors: cycle.resourceCursors,
        resourceDone: cycle.resourceDone
      })
      if (
        runGeneration !== generation ||
        !ready() ||
        cloud.getShopId() !== boundShopId
      ) {
        return
      }
      if (Number(data.syncCursorVersion) !== 3) {
        throw new Error('同步云函数版本过低，请先部署最新 sync 云函数')
      }
      const resetApplied = applyPull(data, cycle)
      if (resetApplied) notifyBusinessReset(data.businessEpoch)
      if (resetApplied) cycle.since = 0
      cycle.through = Number(data.through) || Number(data.serverTime)
      cycle.orderCursor = data.orderCursor || cycle.orderCursor
      cycle.movementCursor = data.movementCursor || cycle.movementCursor
      cycle.orderDone = data.orderDone === true
      cycle.movementDone = data.movementDone === true
      cycle.resourceCursors = data.resourceCursors || cycle.resourceCursors
      cycle.resourceDone = data.resourceDone || cycle.resourceDone
      if (cycle.orderDone && cycle.movementDone &&
          ['stock_snap', 'products', 'categories'].every((name) => cycle.resourceDone[name] === true)) {
        lastPullAt = cycle.forceBootstrapNext ? 0 : cycle.through
        pullCycle = null
      }
      pages++
    }
    stats.lastSyncAt = Date.now()
    stats.lastError = ''
  } catch (error) {
    stats.lastError = String((error && error.message) || error)
    if (!handleMembershipError(error)) handleNameConflict(error)
  } finally {
    if (token === pullToken) pulling = false
  }
}

function pullOnce() {
  if (activePull) return activePull
  const task = doPullOnce()
  activePull = task
  task.then(
    () => {
      if (activePull === task) activePull = null
    },
    () => {
      if (activePull === task) activePull = null
    }
  )
  return task
}

async function doMaintainHolds(force) {
  if (!ready()) return false
  const now = Date.now()
  const boundShopId = cloud.getShopId()
  if (boundShopId !== lastMaintenanceShopId) {
    lastMaintenanceShopId = boundShopId
    lastMaintenanceAttemptAt = 0
  }
  if (!force && now - lastMaintenanceAttemptAt < HOLD_MAINTENANCE_INTERVAL) return false
  lastMaintenanceAttemptAt = now
  const runGeneration = generation
  try {
    const data = await cloud.call('checkout', { action: 'maintainHolds' })
    if (
      runGeneration !== generation ||
      !ready() ||
      cloud.getShopId() !== boundShopId
    ) {
      return false
    }
    stats.lastMaintenanceAt = Date.now()
    stats.lastMaintenanceError = ''
    stats.lastMaintenanceResult = data || null
    return true
  } catch (error) {
    stats.lastMaintenanceError = String((error && error.message) || error)
    if (!handleMembershipError(error)) handleNameConflict(error)
    return false
  }
}

function maintainHolds(force) {
  if (activeMaintenance) return activeMaintenance
  const task = doMaintainHolds(!!force)
  activeMaintenance = task
  task.then(
    () => {
      if (activeMaintenance === task) activeMaintenance = null
    },
    () => {
      if (activeMaintenance === task) activeMaintenance = null
    }
  )
  return task
}

function start() {
  if (!ready()) return
  if (!running) {
    running = true
    timer = setInterval(() => {
      if (!running) return
      pushOnce()
      pullOnce()
      maintainHolds()
    }, PULL_INTERVAL)
  }
  pushOnce().then(() => {
    pullOnce()
    maintainHolds()
  })
}

function stop() {
  generation++
  pullToken++
  running = false
  pushing = false
  pulling = false
  activePush = null
  activePull = null
  activeMaintenance = null
  pullCycle = null
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

function resetCursor() {
  lastPullAt = 0
  pullCycle = null
}

module.exports = {
  mapCloudOrder: mapOrder,
  ready,
  status,
  handleMembershipError,
  handleNameConflict,
  start,
  stop,
  resetCursor,
  pushOnce,
  pullOnce,
  maintainHolds
}
