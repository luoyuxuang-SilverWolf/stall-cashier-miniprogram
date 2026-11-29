// =====================================================================
// 全局状态与业务动作
// 数据全部存在本地（wx storage），无网络依赖，离线完全可用
//
// 存储拆成三个 key，避免单个 key 超过 1MB：
//   state_v2  -> 店铺 / 分类 / 商品 / 购物车 / 挂单
//   orders_v2 -> 订单
//   logs_v2   -> 库存流水
// =====================================================================

const storage = require('./storage')
const calc = require('./calc')
const seed = require('./seed')
const localReport = require('./local-report')

const MODE_KEY = 'mode_v1'

// 两套本地数据完全隔离：单人版 / 多人版
const KEYS = {
  single: { state: 'state_v2', orders: 'orders_v2', logs: 'logs_v2', legacy: 'state_v1' },
  team: { state: 'team_state_v1', orders: 'team_orders_v1', logs: 'team_logs_v1', legacy: '' }
}

let mode = 'single'

function K() {
  return KEYS[mode] || KEYS.single
}

const MAX_ORDERS = 1000
const MAX_LOGS = 800
const DEFAULT_LOW_STOCK = 5

let state = null
let listeners = []
let saveTimer = null

/* ------------------------------ 基础工具 ------------------------------ */

function uid(prefix) {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n
}

function pad4(n) {
  if (n < 10) return '000' + n
  if (n < 100) return '00' + n
  if (n < 1000) return '0' + n
  return '' + n
}

function dayKey(ts) {
  const d = new Date(ts)
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

/** 加权平均成本（分 / 单位） */
function avgCostOf(g) {
  if (!g) return 0
  if (g.stock > 0 && g.stockValue >= 0) {
    return Math.round(g.stockValue / g.stock)
  }
  if (g.cost !== null && g.cost !== undefined) return g.cost
  return 0
}

/** 出库单位成本，未知成本返回 null（毛利按「—」处理，不按 0 算） */
function unitCostOf(g) {
  if (!g) return null
  if (g.stockEnabled !== false) {
    return g.inventoryCostKnown ? avgCostOf(g) : null
  }
  return g.hasCost ? Math.max(0, Math.round(Number(g.cost) || 0)) : null
}

/* ------------------------------ 初始化 ------------------------------ */

function defaultSettings() {
  return {
    vibrate: true,
    mergeSame: true,
    checkoutProfitExpanded: false,
    roundOffRule: 'none',
    allowNegativeStock: false,
    syncOwnerPaymentQr: true,
    payQrWechat: '',
    payQrAlipay: ''
  }
}

function createInitial() {
  return {
    version: 2,
    shop: { id: uid('shop'), name: '我的摊位', businessEpoch: 0, settings: defaultSettings() },
    categories: [{ id: 'cat_default', name: '未分类', sort: 0 }],
    goods: [],
    cart: { items: [] },
    hangs: [],
    orders: [],
    logs: [],
    tombstones: [],
    categoryTombstones: [],
    createdAt: Date.now()
  }
}

function normalizeGoods(g) {
  if (!g || typeof g !== 'object') return null
  if (g.stock === undefined || g.stock === null) g.stock = 0
  g.stock = Math.max(0, Math.round(Number(g.stock) || 0))
  if (g.stockEnabled === undefined) g.stockEnabled = true
  if (g.stockValue === undefined || g.stockValue === null) {
    g.stockValue = Math.round(g.stock * (g.cost || 0))
  }
  if (g.hasCost === undefined) {
    g.hasCost = g.cost !== null && g.cost !== undefined
  }
  if (g.inventoryCostKnown === undefined) g.inventoryCostKnown = !!g.hasCost
  if (g.onShelf === undefined) {
    g.onShelf = g.status === 0 ? false : true
  }
  if (g.lowStock === undefined) g.lowStock = DEFAULT_LOW_STOCK
  g.lowStock = Math.max(0, Math.round(Number(g.lowStock) || 0))
  if (g.unit === undefined) g.unit = '件'
  if (g.status === undefined) g.status = 1
  if (g.version === undefined) g.version = 0
  if (g.dirty === undefined) g.dirty = false
  return g
}

function normalizeCategory(c, index) {
  if (!c || typeof c !== 'object') return null
  if (!c.id) return null
  if (c.sort === undefined) c.sort = index
  if (c.version === undefined) c.version = 0
  if (c.dirty === undefined) c.dirty = false
  return c
}

function normalize(s) {
  const base = s && s.version ? s : createInitial()
  if (!base.shop) base.shop = { id: uid('shop'), name: '我的摊位' }
  base.shop.businessEpoch = Math.max(0, Math.round(Number(base.shop.businessEpoch) || 0))
  base.shop.settings = Object.assign(defaultSettings(), base.shop.settings || {})

  // v2：默认禁止超卖（老数据里是 true，这里强制迁移一次）
  if (base.shop.settings._v !== 2) {
    base.shop.settings.allowNegativeStock = false
    base.shop.settings._v = 2
  }
  if (!Array.isArray(base.categories) || !base.categories.length) {
    base.categories = [{ id: 'cat_default', name: '未分类', sort: 0 }]
  }
  base.categories = base.categories.map(normalizeCategory).filter(Boolean)
  if (!Array.isArray(base.goods)) base.goods = []
  base.goods = base.goods.map(normalizeGoods).filter(Boolean)
  if (!base.cart) base.cart = { items: [] }
  if (!Array.isArray(base.cart.items)) base.cart.items = []
  if (!Array.isArray(base.hangs)) base.hangs = []
  if (!Array.isArray(base.orders)) base.orders = []
  if (!Array.isArray(base.logs)) base.logs = []
  if (!Array.isArray(base.tombstones)) base.tombstones = []
  if (!Array.isArray(base.categoryTombstones)) base.categoryTombstones = []
  base.tombstones = base.tombstones.map((item) =>
    typeof item === 'string' ? { id: item, version: 0 } : item
  )
  base.categoryTombstones = base.categoryTombstones.map((item) =>
    typeof item === 'string' ? { id: item, version: 0 } : item
  )
  if (!base.createdAt) base.createdAt = Date.now()
  if (base.reportRevision !== undefined) base.reportRevision = Math.max(0, Math.round(Number(base.reportRevision) || 0))
  base.version = 2
  return base
}

function init() {
  if (state) return state

  mode = storage.get(MODE_KEY, 'single') === 'team' ? 'team' : 'single'

  const k = K()
  const core = storage.get(k.state, null)
  const orders = storage.get(k.orders, null)
  const logs = storage.get(k.logs, null)

  if (core && core.version === 2) {
    state = normalize(core)
    state.orders = Array.isArray(orders) ? orders : []
    state.logs = Array.isArray(logs) ? logs : []
  } else {
    // 从旧版本迁移（只有单人版有历史数据）
    const legacy = k.legacy ? storage.get(k.legacy, null) : null
    if (legacy) {
      state = normalize(legacy)
      state.orders = Array.isArray(legacy.orders) ? legacy.orders : []
      state.logs = []
      storage.remove(k.legacy)
    } else {
      state = createInitial()
    }
  }

  if (mode === 'team' && state.orders.some((order) => order.creditName || order.creditPhone)) {
    writeAll()
  }
  if (mode === 'single') localReport.initialize(state)
  return state
}

function getMode() {
  return mode
}

/**
 * 切换收银模式。两套数据完全隔离，切过去不会互相污染。
 * 切换前先把当前模式落盘。
 */
function setMode(next) {
  if (next !== 'single' && next !== 'team') return false
  if (next === mode && state) return true

  if (state) flush()

  storage.set(MODE_KEY, next)
  mode = next
  state = null

  init()
  notify()
  return true
}

function getState() {
  if (!state) init()
  return state
}

function subscribe(fn) {
  listeners.push(fn)
  return function unsubscribe() {
    listeners = listeners.filter((f) => f !== fn)
  }
}

function notify() {
  const list = listeners.slice()
  for (let i = 0; i < list.length; i++) {
    try {
      list[i](state)
    } catch (e) {
      console.error('[store] listener error', e)
    }
  }
}

function persist() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(function () {
    saveTimer = null
    writeAll()
  }, 200)
}

function writeAll() {
  const k = K()
  const core = {
    version: 2,
    shop: state.shop,
    categories: state.categories,
    goods: state.goods,
    cart: state.cart,
    hangs: state.hangs,
    tombstones: state.tombstones,
    categoryTombstones: state.categoryTombstones,
    reportRevision: state.reportRevision,
    createdAt: state.createdAt
  }
  const coreSaved = storage.set(k.state, core)
  // 多人版顾客赊账资料按需从云端读取，不落到微信本地持久缓存。
  const ordersSaved = storage.set(k.orders, mode === 'team'
    ? state.orders.map((order) => Object.assign({}, order, { creditName: '', creditPhone: '' }))
    : state.orders)
  const logsSaved = storage.set(k.logs, state.logs)
  if (mode === 'single' && (!coreSaved || !ordersSaved || !logsSaved)) localReport.invalidate()
}

function flush() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  writeAll()
}

/* ------------------------------ 查询 ------------------------------ */

function findGoods(id) {
  const list = getState().goods
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i]
  }
  return null
}

function findOrder(id) {
  const list = getState().orders
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i]
  }
  return null
}

function findLine(key) {
  const items = getState().cart.items
  for (let i = 0; i < items.length; i++) {
    if (items[i].key === key) return items[i]
  }
  return null
}

/* ------------------------------ 库存流水 ------------------------------ */

function addLog(data) {
  const s = getState()
  const product = s.goods.find((item) => item.id === data.goodsId)
  const categoryId = product && product.categoryId || 'history_unknown'
  const category = s.categories.find((item) => item.id === categoryId)
  const log = {
    id: uid('log'),
    goodsId: data.goodsId,
    name: data.name || '',
    categoryId,
    categoryName: category && category.name || '历史分类未知',
    type: data.type, // restock | sale | adjust | void
    delta: calc.roundQty(data.delta),
    before: calc.roundQty(data.before),
    after: calc.roundQty(data.after),
    unitCost: data.unitCost === undefined ? null : data.unitCost,
    amount: data.amount === undefined ? 0 : Math.round(data.amount),
    orderId: data.orderId || '',
    remark: data.remark || '',
    createdAt: Date.now(),
    synced: false
  }
  s.logs.unshift(log)
  if (s.logs.length > MAX_LOGS) s.logs.length = MAX_LOGS
  if (mode === 'single') localReport.recordLog(s, log)
  return log
}

function getLogs(filter) {
  const s = getState()
  let list = s.logs
  if (filter && filter.goodsId) {
    list = list.filter((l) => l.goodsId === filter.goodsId)
  }
  if (filter && filter.type && filter.type !== 'all') {
    list = list.filter((l) => l.type === filter.type)
  }
  return list
}

/* ------------------------------ 商品 ------------------------------ */

function addGoods(data) {
  const s = getState()
  const rawStock = data.stock === undefined ? 0 : Number(data.stock)
  const rawPrice = Number(data.price)
  const rawLowStock = data.lowStock === undefined ? DEFAULT_LOW_STOCK : Number(data.lowStock)
  if (!Number.isInteger(rawStock) || rawStock < 0 || rawStock > 9999) return null
  if (!Number.isInteger(rawPrice) || rawPrice < 0 || rawPrice > 999999) return null
  if (!Number.isInteger(rawLowStock) || rawLowStock < 0 || rawLowStock > 9999) return null
  const stock = rawStock
  const cost =
    data.cost === null || data.cost === undefined || data.cost === ''
      ? null
      : Number(data.cost)
  if (cost !== null && (!Number.isInteger(cost) || cost < 0 || cost > 999999)) return null

  const g = {
    id: uid('g'),
    name: (data.name || '').trim() || '未命名商品',
    price: rawPrice,
    cost: cost,
    hasCost: cost !== null,
    inventoryCostKnown: cost !== null,
    unit: data.unit || '件',
    categoryId: data.categoryId || 'cat_default',
    stock: stock,
    stockValue: cost === null ? 0 : Math.round(stock * cost),
    stockEnabled: data.stockEnabled !== false,
    lowStock: rawLowStock,
    onShelf: data.onShelf !== false,
    favorite: !!data.favorite,
    sort: s.goods.length,
    status: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    version: 0,
    dirty: true
  }

  s.goods.push(g)

  if (stock > 0) {
    addLog({
      goodsId: g.id,
      name: g.name,
      type: 'restock',
      delta: stock,
      before: 0,
      after: stock,
      unitCost: cost,
      amount: cost === null ? 0 : Math.round(stock * cost),
      remark: '新建商品期初库存'
    })
  }

  persist()
  notify()
  return g
}

function updateGoods(id, patch) {
  const g = findGoods(id)
  if (!g) return null

  if (patch.lowStock !== undefined) {
    const rawLowStock = Number(patch.lowStock)
    if (!Number.isInteger(rawLowStock) || rawLowStock < 0 || rawLowStock > 9999) return null
  }
  if (patch.stock !== undefined) {
    const rawStock = Number(patch.stock)
    if (!Number.isInteger(rawStock) || rawStock < 0 || rawStock > 9999) return null
  }
  if (patch.price !== undefined) {
    const rawPrice = Number(patch.price)
    if (!Number.isInteger(rawPrice) || rawPrice < 0 || rawPrice > 999999) return null
  }
  if (patch.cost !== undefined && patch.cost !== null && patch.cost !== '') {
    const rawCost = Number(patch.cost)
    if (!Number.isInteger(rawCost) || rawCost < 0 || rawCost > 999999) return null
  }

  if (patch.name !== undefined) g.name = (patch.name || '').trim() || g.name
  if (patch.price !== undefined) g.price = Number(patch.price)
  if (patch.unit !== undefined) g.unit = patch.unit || '件'
  if (patch.categoryId !== undefined) g.categoryId = patch.categoryId
  if (patch.stockEnabled !== undefined) g.stockEnabled = !!patch.stockEnabled
  if (patch.lowStock !== undefined) {
    g.lowStock = Number(patch.lowStock)
  }
  if (patch.onShelf !== undefined) g.onShelf = !!patch.onShelf
  if (patch.favorite !== undefined) g.favorite = !!patch.favorite
  if (patch.status !== undefined) g.status = patch.status

  if (patch.cost !== undefined) {
    const c = patch.cost === null || patch.cost === '' ? null : Number(patch.cost)
    g.cost = c
    if (c === null) {
      g.hasCost = false
    } else {
      g.hasCost = true
      // 成本字段表示最近进货价，不自动重估现有库存。
      // 如需修正库存总成本，必须走单独的成本重估动作并留下流水。
    }
  }

  if (patch.stock !== undefined) {
    const next = Number(patch.stock)
    const avg = avgCostOf(g)
    g.stock = next
    g.stockValue = Math.round(Math.max(0, next) * avg)
  }

  g.updatedAt = Date.now()
  g.dirty = true
  persist()
  notify()
  return g
}

function removeGoods(id) {
  const s = getState()
  const removed = findGoods(id)
  s.goods = s.goods.filter((g) => g.id !== id)
  s.cart.items = s.cart.items.filter((it) => it.goodsId !== id)
  if (!Array.isArray(s.tombstones)) s.tombstones = []
  if (!s.tombstones.some((item) => (item.id || item) === id)) {
    s.tombstones.push({ id, version: removed ? Number(removed.version) || 0 : 0 })
  }
  persist()
  notify()
}

/** 分类变更后统一标脏，整组推给云端（分类通常只有几个） */
function markCatsDirty() {
  const s = getState()
  s.categories.forEach((c) => {
    c.dirty = true
  })
}

/* ------------------------------ 上下架 ------------------------------ */

function setShelf(goodsId, on) {
  const g = findGoods(goodsId)
  if (!g) return false
  g.onShelf = !!on
  g.updatedAt = Date.now()
  g.dirty = true
  persist()
  notify()
  return true
}

function setShelfBatch(ids, on) {
  const map = {}
  ids.forEach((id) => {
    map[id] = true
  })
  const s = getState()
  s.goods.forEach((g) => {
    if (map[g.id]) {
      g.onShelf = !!on
      g.updatedAt = Date.now()
      g.dirty = true
    }
  })
  persist()
  notify()
}

/** 收银台可见：已上架，且（不跟踪库存 或 还有货） */
function isSellable(g) {
  if (!g) return false
  if (g.onShelf === false) return false
  if (g.stockEnabled && g.stock <= 0) return false
  return true
}

function sellableGoods() {
  return getState().goods.filter((g) => isSellable(g))
}

/* ------------------------------ 入库 / 盘点 ------------------------------ */

function restock(goodsId, qty, unitPrice, remark) {
  const g = findGoods(goodsId)
  if (!g) return null
  const rawQty = Number(qty)
  if (!Number.isInteger(rawQty) || rawQty <= 0 || rawQty > 9999) return null
  const n = rawQty

  const price = Math.round(Number(unitPrice) || 0)
  if (price < 0) return null
  const before = g.stock
  if (before + n > 9999) return null
  const beforeCostKnown = !!g.inventoryCostKnown
  const amount = Math.round(n * price)

  g.stock = calc.roundQty(before + n)
  g.stockValue = Math.round((g.stockValue || 0) + amount)
  g.cost = price
  g.hasCost = true
  g.inventoryCostKnown = before <= 0 || beforeCostKnown

  const log = addLog({
    goodsId: g.id,
    name: g.name,
    type: 'restock',
    delta: n,
    before: before,
    after: g.stock,
    unitCost: price,
    amount: amount,
    remark: remark || '入库'
  })

  persist()
  notify()
  return log
}

function countStock(goodsId, actualQty, remark) {
  const g = findGoods(goodsId)
  if (!g) return null

  const actual = Number(actualQty)
  if (!Number.isInteger(actual) || actual < 0 || actual > 9999) return null

  const before = g.stock
  const delta = calc.roundQty(actual - before)
  if (delta === 0) return null

  const avg = avgCostOf(g)
  const costKnown = before > 0 ? !!g.inventoryCostKnown : !!g.hasCost
  g.stock = actual
  g.stockValue = Math.round(Math.max(0, actual) * avg)
  g.inventoryCostKnown = costKnown

  const log = addLog({
    goodsId: g.id,
    name: g.name,
    type: 'adjust',
    delta: delta,
    before: before,
    after: actual,
    unitCost: avg,
    amount: Math.round(delta * avg),
    remark: remark || '盘点调整'
  })

  persist()
  notify()
  return log
}

/** 显式修正库存总成本；不改变库存数量，必须留下原因和流水。 */
function revalueStock(goodsId, totalValue, reason) {
  const g = findGoods(goodsId)
  if (!g) return null
  const value = Math.round(Number(totalValue))
  const why = String(reason || '').trim()
  if (!Number.isFinite(value) || value < 0 || !why) return null
  if (g.stock <= 0 && value !== 0) return null

  const beforeValue = Math.max(0, Math.round(g.stockValue || 0))
  if (beforeValue === value && g.inventoryCostKnown) return null
  g.stockValue = value
  g.inventoryCostKnown = true

  const log = addLog({
    goodsId: g.id,
    name: g.name,
    type: 'revalue',
    delta: 0,
    before: g.stock,
    after: g.stock,
    unitCost: g.stock > 0 ? Math.round(value / g.stock) : 0,
    amount: value - beforeValue,
    remark: why
  })

  persist()
  notify()
  return log
}

/* ------------------------------ 分类 ------------------------------ */

function addCategory(name) {
  const s = getState()
  const n = (name || '').trim()
  if (!n) return null
  const now = Date.now()
  const c = {
    id: uid('cat'),
    name: n,
    sort: s.categories.length,
    version: 0,
    updatedAt: now,
    dirty: true
  }
  s.categories.push(c)
  persist()
  notify()
  return c
}

function renameCategory(id, name) {
  const s = getState()
  const c = s.categories.filter((x) => x.id === id)[0]
  if (!c) return
  c.name = (name || '').trim() || c.name
  c.updatedAt = Date.now()
  markCatsDirty()
  persist()
  notify()
}

function removeCategory(id) {
  const s = getState()
  if (id === 'cat_default') return
  const removed = s.categories.filter((category) => category.id === id)[0]
  s.goods.forEach((g) => {
    if (g.categoryId === id) {
      g.categoryId = 'cat_default'
      g.updatedAt = Date.now()
      g.dirty = true
    }
  })
  s.categories = s.categories.filter((c) => c.id !== id)
  if (!Array.isArray(s.categoryTombstones)) s.categoryTombstones = []
  if (!s.categoryTombstones.some((item) => (item.id || item) === id)) {
    s.categoryTombstones.push({ id, version: removed ? Number(removed.version) || 0 : 0 })
  }
  markCatsDirty()
  persist()
  notify()
}

/** 连分类下的商品一起删掉（购物车里也要清掉，避免卖出去一个已删除的商品） */
function removeCategoryWithGoods(id) {
  const s = getState()
  if (id === 'cat_default') return false

  const doomed = {}
  const removedCategory = s.categories.filter((category) => category.id === id)[0]
  s.goods.forEach((g) => {
    if (g.categoryId === id) doomed[g.id] = g
  })

  s.goods = s.goods.filter((g) => !doomed[g.id])
  s.cart.items = s.cart.items.filter((it) => !doomed[it.goodsId])
  s.categories = s.categories.filter((c) => c.id !== id)

  if (!Array.isArray(s.tombstones)) s.tombstones = []
  Object.keys(doomed).forEach((goodsId) => {
    if (!s.tombstones.some((item) => (item.id || item) === goodsId)) {
      s.tombstones.push({ id: goodsId, version: Number(doomed[goodsId].version) || 0 })
    }
  })
  if (!Array.isArray(s.categoryTombstones)) s.categoryTombstones = []
  if (!s.categoryTombstones.some((item) => (item.id || item) === id)) {
    s.categoryTombstones.push({
      id,
      version: removedCategory ? Number(removedCategory.version) || 0 : 0
    })
  }

  markCatsDirty()
  persist()
  notify()
  return true
}

/** 分类上下移动：直接交换数组位置，数组顺序就是收银台 Tab 的顺序 */
function moveCategory(id, dir) {
  const s = getState()
  const idx = s.categories.map((c) => c.id).indexOf(id)
  if (idx < 0) return false

  const target = idx + dir
  if (target < 0 || target >= s.categories.length) return false

  const tmp = s.categories[idx]
  s.categories[idx] = s.categories[target]
  s.categories[target] = tmp

  const now = Date.now()
  s.categories.forEach((category, index) => {
    category.sort = index
    category.updatedAt = now
  })

  markCatsDirty()
  persist()
  notify()
  return true
}

/* ------------------------------ 购物车 ------------------------------ */

/* ------------------------------ 库存上限 ------------------------------ */

function oversellAllowed() {
  return mode !== 'team' && !!getState().shop.settings.allowNegativeStock
}

/** 这个商品还能卖多少；Infinity 表示不跟踪库存或允许超卖 */
function stockLimit(goodsId) {
  const g = findGoods(goodsId)
  if (!g || g.stockEnabled === false) return Infinity
  if (oversellAllowed()) return Infinity
  return Math.max(0, calc.roundQty(g.stock))
}

/** 购物车里这件商品一共几个（同商品多行要合并算） */
function cartQtyOf(goodsId) {
  const items = getState().cart.items
  let n = 0
  for (let i = 0; i < items.length; i++) {
    if (items[i].goodsId === goodsId) n += items[i].qty
  }
  return calc.roundQty(n)
}

function addToCart(goodsId) {
  const s = getState()
  const g = findGoods(goodsId)
  if (!g) return { ok: false, message: '商品不存在' }

  const unique = {}
  s.cart.items.forEach((item) => {
    unique[item.goodsId] = true
  })
  if (!unique[goodsId] && Object.keys(unique).length >= 30) {
    return { ok: false, message: '一单最多 30 种不同商品' }
  }

  const limit = stockLimit(goodsId)
  if (cartQtyOf(goodsId) + 1 > limit) {
    return {
      ok: false,
      message: g.name + ' 只剩 ' + calc.roundQty(limit) + ' ' + (g.unit || '件')
    }
  }

  let line = null
  if (s.shop.settings.mergeSame) {
    for (let i = 0; i < s.cart.items.length; i++) {
      const it = s.cart.items[i]
      if (it.goodsId === goodsId && it.discountType === 'none' && it.price === g.price) {
        line = it
        break
      }
    }
  }

  if (line) {
    line.qty = calc.roundQty(line.qty + 1)
    line.cost = unitCostOf(g)
  } else {
    line = {
      key: uid('l'),
      goodsId: g.id,
      name: g.name,
      unit: g.unit || '件',
      price: g.price,
      basePrice: g.price,
      cost: unitCostOf(g),
      qty: 1,
      discountType: 'none',
      discountValue: 0
    }
    s.cart.items.push(line)
  }

  persist()
  notify()
  return { ok: true, line }
}

function updateLine(key, patch) {
  const line = findLine(key)
  if (!line) return null

  if (patch.qty !== undefined) {
    const qty = Number(patch.qty)
    if (!Number.isInteger(qty) || qty < 0 || qty > 9999) return null
  }
  if (patch.price !== undefined) {
    const price = Number(patch.price)
    if (!Number.isInteger(price) || price < 0 || price > 999999) return null
  }
  if (
    patch.discountType !== undefined &&
    ['none', 'percent', 'fixed_price', 'deduct'].indexOf(patch.discountType) < 0
  ) {
    return null
  }
  if (patch.discountValue !== undefined) {
    const discountValue = Number(patch.discountValue)
    if (!Number.isInteger(discountValue) || discountValue < 0 || discountValue > 999999) {
      return null
    }
  }

  if (patch.qty !== undefined) {
    const rawQty = Number(patch.qty)
    let q = rawQty
    const limit = stockLimit(line.goodsId)
    if (limit !== Infinity) {
      const others = Math.round(cartQtyOf(line.goodsId) - line.qty)
      const max = Math.max(0, Math.floor(limit - others))
      if (q > max) q = max
    }
    line.qty = q
  }
  if (patch.price !== undefined) {
    const price = Number(patch.price)
    line.price = price
  }
  if (patch.discountType !== undefined) line.discountType = patch.discountType
  if (patch.discountValue !== undefined) {
    line.discountValue = Number(patch.discountValue)
  }

  if (line.qty <= 0) {
    removeLine(key)
    return null
  }

  persist()
  notify()
  return line
}

function incLine(key) {
  const line = findLine(key)
  if (!line) return
  updateLine(key, { qty: calc.roundQty(line.qty + 1) })
}

function decLine(key) {
  const line = findLine(key)
  if (!line) return
  updateLine(key, { qty: calc.roundQty(line.qty - 1) })
}

function removeLine(key) {
  const s = getState()
  s.cart.items = s.cart.items.filter((it) => it.key !== key)
  persist()
  notify()
}

function clearCart() {
  const s = getState()
  s.cart.items = []
  persist()
  notify()
}

/* ------------------------------ 挂单 ------------------------------ */

function hangCart(label) {
  const s = getState()
  if (!s.cart.items.length) return null
  const hang = {
    id: uid('h'),
    label: label || '顾客 ' + (s.hangs.length + 1),
    items: clone(s.cart.items),
    createdAt: Date.now()
  }
  s.hangs.push(hang)
  s.cart.items = []
  persist()
  notify()
  return hang
}

function resumeHang(id) {
  const s = getState()
  const hang = s.hangs.filter((h) => h.id === id)[0]
  if (!hang) return false

  if (s.cart.items.length) {
    s.hangs.push({
      id: uid('h'),
      label: '顾客 ' + (s.hangs.length + 1),
      items: clone(s.cart.items),
      createdAt: Date.now()
    })
  }

  s.hangs = s.hangs.filter((h) => h.id !== id)
  s.cart.items = hang.items
  persist()
  notify()
  return true
}

function dropHang(id) {
  const s = getState()
  s.hangs = s.hangs.filter((h) => h.id !== id)
  persist()
  notify()
}

/* ------------------------------ 订单 ------------------------------ */

function nextOrderNo(ts) {
  const s = getState()
  const d = new Date(ts)
  const day = '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
  let count = 0
  s.orders.forEach((o) => {
    if (o.no && o.no.indexOf(day) === 0) count++
  })
  return day + '-' + pad4(count + 1)
}

/** 按库存总值比例出库；一次售罄时把尾差全部带走，保证 qty=0 时 value=0。 */
function proportionalInventoryCost(g, qty) {
  const value = Math.max(0, Math.round((g && g.stockValue) || 0))
  const stock = Math.max(0, Number(g && g.stock) || 0)
  const sell = Math.max(0, Number(qty) || 0)
  if (value <= 0 || stock <= 0 || sell <= 0) return 0
  if (sell >= stock) return value
  return Math.min(value, Math.max(0, Math.round((value * sell) / stock)))
}

/** 给订单行分配成本，并返回每个商品实际应扣的库存数量与金额。 */
function applyOrderCosts(result) {
  const groups = {}
  result.items.forEach((item, index) => {
    if (!groups[item.goodsId]) groups[item.goodsId] = { qty: 0, indexes: [] }
    groups[item.goodsId].qty += item.qty
    groups[item.goodsId].indexes.push(index)
  })

  let costTotal = 0
  let missingCost = false
  const movements = []

  Object.keys(groups).forEach((goodsId) => {
    const group = groups[goodsId]
    const g = findGoods(goodsId)
    if (!g) return
    const tracked = g.stockEnabled !== false
    const inventoryCost = tracked ? proportionalInventoryCost(g, group.qty) : 0
    let reportCost = null

    const reportCostKnown = tracked ? !!g.inventoryCostKnown : !!g.hasCost
    if (reportCostKnown) {
      reportCost = tracked
        ? inventoryCost
        : Math.round(Math.max(0, Number(g.cost) || 0) * group.qty)
    } else {
      missingCost = true
    }

    const allocations =
      reportCost === null
        ? null
        : calc.allocate(
            reportCost,
            group.indexes.map((index) => result.items[index].qty)
          )
    const inventoryAllocations = calc.allocate(
      inventoryCost,
      group.indexes.map((index) => result.items[index].qty)
    )

    group.indexes.forEach((index, allocationIndex) => {
      const item = result.items[index]
      const lineCost = allocations === null ? null : allocations[allocationIndex]
      item.unitCost = lineCost === null ? null : Math.round(lineCost / item.qty)
      item.lineCost = lineCost
      item.costUnit = item.unitCost
      item.cost = lineCost
      item.inventoryCost = tracked ? inventoryAllocations[allocationIndex] : 0
      item.inventoryCostKnown = tracked ? !!g.inventoryCostKnown : !!g.hasCost
      item.profit = lineCost === null ? null : item.paid - lineCost
      item.stockTracked = tracked
      item.deductedQty = tracked ? item.qty : 0
      if (lineCost !== null) costTotal += lineCost
    })

    movements.push({ goodsId, qty: group.qty, inventoryCost, tracked })
  })

  result.cost = missingCost ? null : costTotal
  result.profit = result.cost === null ? null : result.receivable - result.cost
  result.missingCost = missingCost
  return movements
}

function createOrder(opt) {
  opt = opt || {}
  const s = getState()
  if (!s.cart.items.length) return { ok: false, message: '购物车是空的' }

  // 最后一道防线：不管数量是从哪条路径改的，结算前都过一遍
  const need = {}
  for (let lineIndex = 0; lineIndex < s.cart.items.length; lineIndex++) {
    const it = s.cart.items[lineIndex]
    if (!Number.isInteger(Number(it.qty)) || it.qty <= 0 || it.qty > 9999) {
      return { ok: false, message: '第 ' + (lineIndex + 1) + ' 行数量不正确，当前只支持整数' }
    }
    if (!Number.isInteger(Number(it.price)) || it.price < 0 || it.price > 999999) {
      return { ok: false, message: '第 ' + (lineIndex + 1) + ' 行售价不正确' }
    }
    need[it.goodsId] = calc.roundQty((need[it.goodsId] || 0) + it.qty)
  }
  const ids = Object.keys(need)
  if (ids.length > 30) return { ok: false, message: '一单最多 30 种不同商品' }
  const skipStock = mode !== 'team' && !!s.shop.settings.allowNegativeStock

  for (let i = 0; i < ids.length; i++) {
    const g = findGoods(ids[i])

    if (!g) {
      return { ok: false, message: '有商品已经被删除了，请从购物车移除后再结算' }
    }
    if (skipStock || g.stockEnabled === false) continue

    const left = Math.max(0, calc.roundQty(g.stock))
    if (need[ids[i]] > left) {
      return {
        ok: false,
        message:
          g.name +
          ' 只剩 ' +
          left +
          ' ' +
          (g.unit || '件') +
          '，这单要 ' +
          need[ids[i]] +
          ' 个'
      }
    }
  }

  const payMethods = ['wechat', 'alipay', 'cash', 'credit', 'gift']
  const payMethod = opt.payMethod || 'wechat'
  if (payMethods.indexOf(payMethod) < 0) return { ok: false, message: '收款方式不正确' }
  const creditName = String(opt.creditName || '').trim().slice(0, 20)
  const creditPhone = String(opt.creditPhone || '').replace(/\D/g, '').slice(0, 20)
  if (payMethod === 'credit' && !creditName) {
    return { ok: false, message: '赊账要填写姓名' }
  }
  if (creditPhone && !/^\d{11}$/.test(creditPhone)) {
    return { ok: false, message: '手机号应为 11 位数字' }
  }
  const orderDiscountType = payMethod === 'gift' ? 'manual' : opt.orderDiscountType
  const orderDiscountValue = payMethod === 'gift' ? 0 : opt.orderDiscountValue
  const roundOffRule = payMethod === 'gift' ? 'none' : opt.roundOffRule

  const result = calc.calcOrder({
    items: s.cart.items.map((item) => Object.assign({}, item, { cost: null })),
    orderDiscountType,
    orderDiscountValue,
    roundOffRule,
    roundOffValue: opt.roundOffValue,
    paidAmount: opt.paidAmount
  })

  if (!result.ok) {
    console.error('[store] order checksum failed', result)
    return { ok: false, message: '订单金额计算失败，请返回购物车检查' }
  }
  if (payMethod === 'cash' && result.paidAmount !== null && result.change < 0) {
    return { ok: false, message: '实收金额不能少于应收金额' }
  }

  const movements = applyOrderCosts(result)

  const now = Date.now()
  const categoryById = Object.create(null)
  s.categories.forEach((category) => { categoryById[category.id] = category.name })
  const order = {
    id: uid('o'),
    schemaVersion: 2,
    no: nextOrderNo(now),
    items: result.items.map((it) => ({
      goodsId: it.goodsId,
      name: it.name,
      unit: it.unit,
      categoryId: (findGoods(it.goodsId) || {}).categoryId || 'cat_default',
      categoryName: categoryById[(findGoods(it.goodsId) || {}).categoryId || 'cat_default'] || '历史分类未知',
      qty: it.qty,
      price: it.price,
      basePrice: it.basePrice === undefined ? it.price : it.basePrice,
      cost: it.lineCost,
      unitCost: it.unitCost,
      lineCost: it.lineCost,
      inventoryCost: it.inventoryCost,
      inventoryCostKnown: !!it.inventoryCostKnown,
      discountType: it.discountType,
      discountValue: it.discountValue,
      lineOriginal: it.original,
      lineSubtotal: it.subtotal,
      lineDiscount: it.lineDiscount,
      linePaid: it.paid,
      lineProfit: it.profit,
      stockTracked: it.stockTracked,
      deductedQty: it.deductedQty
    })),
    itemCount: result.itemCount,
    originalAmount: result.originalAmount,
    itemDiscount: result.itemDiscount,
    orderDiscount: result.orderDiscount,
    roundOff: result.roundOff,
    receivable: result.receivable,
    paidAmount:
      payMethod === 'credit' || payMethod === 'gift'
        ? 0
        : result.paidAmount === null
        ? result.receivable
        : result.paidAmount,
    changeAmount: payMethod === 'cash' ? result.change : null,
    costTotal: result.cost,
    profit: result.profit,
    payMethod,
    creditName,
    creditPhone,
    settled: payMethod === 'credit' ? false : true,
    settledAt: null,
    paymentRevision: 0,
    remark: opt.remark || '',
    status: 'paid',
    createdAt: now,
    updatedAt: now,
    synced: false
  }

  // 每个商品只扣一次库存，避免同商品多行重复舍入。
  movements.forEach((movement) => {
    const g = findGoods(movement.goodsId)
    if (!g || !movement.tracked) return
    const before = g.stock
    g.stock = Math.round(before - movement.qty)
    g.stockValue = g.stock === 0 ? 0 : Math.max(0, Math.round((g.stockValue || 0) - movement.inventoryCost))
    addLog({
      goodsId: g.id,
      name: g.name,
      type: 'sale',
      delta: -movement.qty,
      before: before,
      after: g.stock,
      unitCost: movement.qty > 0 ? Math.round(movement.inventoryCost / movement.qty) : 0,
      amount: -movement.inventoryCost,
      orderId: order.id
    })
  })

  s.orders.unshift(order)
  if (s.orders.length > MAX_ORDERS) s.orders.length = MAX_ORDERS
  if (mode === 'single') {
    localReport.recordOrder(s, order)
    if (payMethod !== 'credit' && payMethod !== 'gift') {
      localReport.recordReceipt(s, order.receivable, now)
    }
  }
  s.cart.items = []

  persist()
  notify()
  return { ok: true, order }
}

function voidOrder(id, reason) {
  const order = findOrder(id)
  if (!order || order.status !== 'paid') return false
  const why = String(reason || '').trim()
  if (!why || order.schemaVersion !== 2) return false

  const groups = {}
  for (let i = 0; i < order.items.length; i++) {
    const item = order.items[i]
    if (!item.stockTracked || !(Number(item.deductedQty) > 0)) continue
    const g = findGoods(item.goodsId)
    const inventoryCost =
      item.inventoryCost !== undefined && item.inventoryCost !== null
        ? Math.round(Number(item.inventoryCost) || 0)
        : item.lineCost !== undefined && item.lineCost !== null
        ? Math.round(Number(item.lineCost) || 0)
        : null
    if (!g || inventoryCost === null) return false
    if (!groups[item.goodsId]) {
      groups[item.goodsId] = {
        goods: g,
        qty: 0,
        value: 0,
        costKnown: !!item.inventoryCostKnown
      }
    }
    groups[item.goodsId].qty += Number(item.deductedQty)
    groups[item.goodsId].value += inventoryCost
    groups[item.goodsId].costKnown = groups[item.goodsId].costKnown || !!item.inventoryCostKnown
  }

  order.status = 'void'
  order.voidedAt = Date.now()
  order.updatedAt = order.voidedAt
  order.voidReason = why
  order.synced = false

  Object.keys(groups).forEach((goodsId) => {
    const group = groups[goodsId]
    const g = group.goods
    const before = g.stock
    g.stock = Math.round(before + group.qty)
    g.stockValue = Math.round((g.stockValue || 0) + group.value)
    g.inventoryCostKnown = !!g.inventoryCostKnown || group.costKnown

    addLog({
      goodsId: g.id,
      name: g.name,
      type: 'void',
      delta: group.qty,
      before: before,
      after: g.stock,
      unitCost: group.qty > 0 ? Math.round(group.value / group.qty) : 0,
      amount: group.value,
      orderId: order.id,
      remark: '撤单回滚：' + why
    })
  })

  if (mode === 'single') localReport.recordVoid(getState(), order)

  persist()
  notify()
  return true
}

/* ------------------------------ 赊账 ------------------------------ */

/** 切换赊账单的「已结清 / 未收」 */
function settleOrder(id) {
  const o = findOrder(id)
  if (!o || o.payMethod !== 'credit' || o.status !== 'paid') return false

  o.settled = !o.settled
  o.settledAt = o.settled ? Date.now() : null
  o.updatedAt = Date.now()
  o.synced = false
  if (mode === 'single') {
    o.paymentRevision = Math.max(0, Math.round(Number(o.paymentRevision) || 0)) + 1
    localReport.recordReceipt(getState(), o.settled ? o.receivable : -o.receivable,
      o.updatedAt, { amount: o.settled ? -o.receivable : o.receivable,
        count: o.settled ? -1 : 1 })
  }

  persist()
  notify()
  return true
}

/** 未收赊账合计 */
function unsettledSummary() {
  const s = getState()
  let amount = 0
  let count = 0

  s.orders.forEach((o) => {
    if (o.payMethod === 'credit' && o.status === 'paid' && !o.settled) {
      amount += o.receivable
      count++
    }
  })

  return { amount, count }
}

/** 历史欠款人（去重，最近一次在前），用于结算页快速带出 */
function debtors(limit) {
  const s = getState()
  const map = {}
  const list = []

  s.orders.forEach((o) => {
    if (o.payMethod !== 'credit') return
    if (!o.creditName) return

    const key = o.creditName + '|' + (o.creditPhone || '')
    const existed = map[key]

    if (existed) {
      existed.count++
      if (!o.settled) existed.unsettled = true
      return
    }

    const item = {
      key,
      name: o.creditName,
      phone: o.creditPhone || '',
      count: 1,
      unsettled: !o.settled,
      at: o.createdAt
    }
    map[key] = item
    list.push(item)
  })

  list.sort((a, b) => b.at - a.at)
  return limit ? list.slice(0, limit) : list
}

/** 局部更新一笔订单（云端操作成功后同步本地缓存） */
function patchOrder(id, patch) {
  const s = getState()
  for (let i = 0; i < s.orders.length; i++) {
    if (s.orders[i].id === id) {
      Object.assign(s.orders[i], patch, { synced: true })
      persist()
      notify()
      return s.orders[i]
    }
  }
  return null
}

/** 云端结算成功后，把订单塞进本地缓存（多人版） */
function ingestOrder(order) {
  if (!order || !order.id) return null
  const s = getState()

  for (let i = 0; i < s.orders.length; i++) {
    if (s.orders[i].id === order.id) {
      Object.assign(s.orders[i], order, { synced: true })
      persist()
      notify()
      return s.orders[i]
    }
  }

  const local = Object.assign({}, order, { synced: true })
  s.orders.unshift(local)
  s.orders.sort((a, b) => b.createdAt - a.createdAt)
  if (s.orders.length > MAX_ORDERS) s.orders.length = MAX_ORDERS

  persist()
  notify()
  return local
}

/* ------------------------------ 统计 ------------------------------ */

function ordersBetween(from, to) {
  return getState().orders.filter((o) => o.createdAt >= from && o.createdAt < to)
}

function startOfDay(ts) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function summarize(orders) {
  const r = {
    count: 0,
    voidCount: 0,
    gmv: 0,
    receivable: 0,
    discount: 0,
    roundOff: 0,
    cost: 0,
    profit: 0,
    missingCost: false,
    avg: 0,
    payMap: {},
    payCountMap: {}
  }

  orders.forEach((o) => {
    if (o.status === 'void') {
      r.voidCount++
      return
    }
    if (o.status !== 'paid') return
    r.count++
    r.gmv += o.originalAmount
    r.receivable += o.receivable
    r.discount += o.itemDiscount + o.orderDiscount
    r.roundOff += o.roundOff

    if (o.costTotal === null || o.costTotal === undefined) {
      r.missingCost = true
    } else {
      r.cost += o.costTotal
      r.profit += o.profit || 0
    }

    const p = o.payMethod || 'other'
    r.payMap[p] = (r.payMap[p] || 0) + o.receivable
    r.payCountMap[p] = (r.payCountMap[p] || 0) + 1
  })

  r.avg = r.count ? Math.round(r.receivable / r.count) : 0
  return r
}

function goodsRank(orders, limit) {
  const map = {}
  orders.forEach((o) => {
    if (o.status !== 'paid') return
    o.items.forEach((it) => {
      const key = it.goodsId || it.name
      if (!map[key]) {
        map[key] = { goodsId: key, name: it.name, qty: 0, amount: 0 }
      }
      map[key].qty += it.qty
      map[key].amount += it.linePaid
    })
  })
  const list = Object.keys(map).map((k) => map[k])
  list.sort((a, b) => b.qty - a.qty)
  return limit ? list.slice(0, limit) : list
}

/** 库存概览 */
function inventorySummary() {
  const s = getState()
  const r = {
    sku: s.goods.length,
    value: 0,
    onShelf: 0,
    offShelf: 0,
    outOfStock: 0,
    lowStock: 0,
    negative: 0,
    missingCost: 0
  }

  s.goods.forEach((g) => {
    r.value += Math.max(0, g.stockValue || 0)
    if (g.stockEnabled && g.stock > 0 && !g.inventoryCostKnown) r.missingCost++
    if (g.onShelf) r.onShelf++
    else r.offShelf++

    if (!g.stockEnabled) return
    if (g.stock < 0) r.negative++
    if (g.stock <= 0) r.outOfStock++
    else if (g.lowStock > 0 && g.stock <= g.lowStock) r.lowStock++
  })

  return r
}

/** 分类维度的库存金额 */
function inventoryByCategory() {
  const s = getState()
  const map = {}
  const catName = {}
  s.categories.forEach((c) => {
    catName[c.id] = c.name
  })

  s.goods.forEach((g) => {
    const cid = g.categoryId || 'cat_default'
    if (!map[cid]) {
      map[cid] = { id: cid, name: catName[cid] || '未分类', value: 0, qty: 0, missingCost: 0 }
    }
    map[cid].value += Math.max(0, g.stockValue || 0)
    map[cid].qty += Math.max(0, g.stock)
    if (g.stockEnabled && g.stock > 0 && !g.inventoryCostKnown) map[cid].missingCost++
  })

  const list = Object.keys(map).map((k) => map[k])
  list.sort((a, b) => b.value - a.value)
  return list
}

/** 滞销：有库存但近 N 天没卖出去 */
function slowMovers(days, limit) {
  const s = getState()
  const since = Date.now() - days * 86400000
  const sold = {}

  s.orders.forEach((o) => {
    if (o.status === 'void') return
    if (o.createdAt < since) return
    o.items.forEach((it) => {
      sold[it.goodsId] = true
    })
  })

  const list = s.goods
    .filter((g) => g.stock > 0 && !sold[g.id])
    .map((g) => ({
      id: g.id,
      name: g.name,
      stock: g.stock,
      unit: g.unit,
      value: Math.max(0, g.stockValue || 0),
      costKnown: !!g.inventoryCostKnown
    }))
    .sort((a, b) => b.value - a.value)

  return limit ? list.slice(0, limit) : list
}

/* ------------------------------ 设置 ------------------------------ */

function updateSettings(patch) {
  const s = getState()
  const next = Object.assign({}, patch)
  if (mode === 'team') next.allowNegativeStock = false
  s.shop.settings = Object.assign({}, s.shop.settings, next)
  persist()
  notify()
}

function updateShop(patch) {
  const s = getState()
  s.shop = Object.assign({}, s.shop, patch)
  persist()
  notify()
}

/* ------------------------------ 同步标记 ------------------------------ */

/** 推送成功后清脏标记；不 notify，避免触发无意义的渲染 */
function markSynced(kind, ids) {
  if (!ids || !ids.length) return
  const s = getState()
  const set = {}
  ids.forEach((id) => {
    set[id] = true
  })

  if (kind === 'logs') {
    s.logs.forEach((l) => {
      if (set[l.id]) l.synced = true
    })
  } else if (kind === 'orders') {
    s.orders.forEach((o) => {
      if (set[o.id]) o.synced = true
    })
  } else if (kind === 'goods') {
    s.goods.forEach((g) => {
      if (set[g.id]) g.dirty = false
    })
  } else if (kind === 'categories') {
    s.categories.forEach((c) => {
      if (set[c.id]) c.dirty = false
    })
  }

  persist()
}

/** 按服务端确认的版本清脏；若发送过程中对象又被编辑，则保留 dirty 等待下一轮。 */
function applySyncAcks(kind, acks) {
  if (!Array.isArray(acks) || !acks.length) return
  const s = getState()
  const byId = {}
  acks.forEach((ack) => {
    if (ack && ack.id) byId[ack.id] = ack
  })
  const list = kind === 'goods' ? s.goods : s.categories
  list.forEach((item) => {
    const ack = byId[item.id]
    if (!ack) return
    if ((Number(item.updatedAt) || 0) !== (Number(ack.clientUpdatedAt) || 0)) return
    item.version = Number(ack.version) || item.version || 0
    item.updatedAt = Number(ack.updatedAt) || item.updatedAt
    item.dirty = false
    item.syncError = ''
  })
  persist()
}

function markSyncErrors(kind, errors) {
  if (!Array.isArray(errors) || !errors.length) return
  const s = getState()
  const byId = {}
  errors.forEach((error) => {
    if (error && error.id) byId[error.id] = error
  })
  const list = kind === 'goods' ? s.goods : s.categories
  list.forEach((item) => {
    const error = byId[item.id]
    if (error) item.syncError = error.message || error.code || '同步失败'
  })
  persist()
}

function clearTombstones(ids, kind) {
  const s = getState()
  const set = {}
  ids.forEach((id) => {
    set[id] = true
  })
  if (kind === 'categories') {
    s.categoryTombstones = (s.categoryTombstones || []).filter(
      (item) => !set[item.id || item]
    )
  } else {
    s.tombstones = (s.tombstones || []).filter((item) => !set[item.id || item])
  }
  persist()
}

/** 刚绑定摊位时，把现有数据全部标脏，第一次 push 才能整包上传 */
function markAllDirty() {
  const s = getState()
  s.goods.forEach((g) => {
    g.dirty = true
  })
  s.categories.forEach((c) => {
    c.dirty = true
  })
  persist()
}

/* ------------------------------ 数据 ------------------------------ */

function loadDemo() {
  const s = getState()
  const data = seed.demo()
  const catMap = {}

  data.categories.forEach((name) => {
    const existed = s.categories.filter((c) => c.name === name)[0]
    if (existed) {
      catMap[name] = existed.id
      return
    }
    const c = {
      id: uid('cat'),
      name: name,
      sort: s.categories.length,
      version: 0,
      updatedAt: Date.now(),
      dirty: true
    }
    s.categories.push(c)
    catMap[name] = c.id
  })

  data.goods.forEach((g) => {
    // 已经存在的同名商品就跳过，避免反复点「添加示例商品」造出一堆重复
    const dup = s.goods.filter((x) => x.name === g.name)[0]
    if (dup) return

    const stock = Number(g.stock) || 0
    const cost = g.cost === undefined ? null : g.cost
    const item = {
      id: uid('g'),
      name: g.name,
      price: g.price,
      cost: cost,
      hasCost: cost !== null,
      inventoryCostKnown: cost !== null,
      unit: g.unit,
      categoryId: catMap[g.cat] || 'cat_default',
      stock: stock,
      stockValue: cost === null ? 0 : Math.round(stock * cost),
      stockEnabled: true,
      lowStock: g.lowStock === undefined ? DEFAULT_LOW_STOCK : g.lowStock,
      onShelf: true,
      favorite: !!g.favorite,
      sort: s.goods.length,
      status: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      version: 0,
      dirty: true
    }
    s.goods.push(item)

    if (stock > 0) {
      addLog({
        goodsId: item.id,
        name: item.name,
        type: 'restock',
        delta: stock,
        before: 0,
        after: stock,
        unitCost: cost,
        amount: cost === null ? 0 : Math.round(stock * cost),
        remark: '示例商品期初库存'
      })
    }
  })

  persist()
  notify()
}

function resetAll() {
  if (mode === 'single') localReport.clear()
  state = createInitial()
  if (mode === 'single') localReport.initialize(state)
  flush()
  notify()
}

/**
 * 多人版云端清除经营数据后的本地重置。
 * 保留摊位名称、成员绑定不在 store 中、收款与本机偏好设置，只清业务缓存。
 */
function resetBusinessData(options) {
  const current = getState()
  const preservedShop = clone(current.shop || {})
  const next = createInitial()
  const remote = (options && options.shop) || {}
  const epoch = Math.max(
    0,
    Math.round(Number((options && options.businessEpoch) || remote.businessEpoch) || 0)
  )

  next.shop = preservedShop
  if (remote.name) next.shop.name = String(remote.name)
  next.shop.businessEpoch = epoch
  next.categories = [
    {
      id: 'cat_default',
      name: '未分类',
      sort: 0,
      version: Math.max(0, Math.round(Number(options && options.defaultCategoryVersion) || 0)),
      updatedAt: Number(options && options.resetAt) || Date.now(),
      dirty: false,
      syncError: ''
    }
  ]
  state = normalize(next)
  flush()
  notify()
  return state
}

module.exports = {
  init,
  getState,
  subscribe,
  notify,
  flush,
  findGoods,
  findOrder,
  findLine,

  avgCostOf,
  unitCostOf,

  addGoods,
  updateGoods,
  removeGoods,
  setShelf,
  setShelfBatch,
  isSellable,
  sellableGoods,

  restock,
  countStock,
  revalueStock,
  getLogs,

  addCategory,
  renameCategory,
  removeCategory,
  removeCategoryWithGoods,
  moveCategory,

  stockLimit,
  cartQtyOf,
  addToCart,
  updateLine,
  incLine,
  decLine,
  removeLine,
  clearCart,

  hangCart,
  resumeHang,
  dropHang,

  createOrder,
  voidOrder,
  ingestOrder,
  patchOrder,
  settleOrder,
  unsettledSummary,
  debtors,

  ordersBetween,
  startOfDay,
  dayKey,
  summarize,
  goodsRank,
  inventorySummary,
  inventoryByCategory,
  slowMovers,

  updateSettings,
  updateShop,
  loadDemo,
  resetAll,
  resetBusinessData,

  markSynced,
  applySyncAcks,
  markSyncErrors,
  clearTombstones,
  markAllDirty,
  getMode,
  setMode
}
