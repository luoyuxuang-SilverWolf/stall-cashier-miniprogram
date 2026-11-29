const store = require('../../core/store')
const money = require('../../core/money')
const access = require('../../core/access')
const sync = require('../../core/sync')

const FILTERS = [
  { key: 'all', name: '全部' },
  { key: 'on', name: '在售' },
  { key: 'out', name: '缺货' },
  { key: 'off', name: '下架' }
]

function urgency(g) {
  if (!g.stockEnabled) return 3
  if (g.stock <= 0) return 0
  if (g.lowStock > 0 && g.stock <= g.lowStock) return 1
  return 2
}

Page({
  data: {
    summary: {},
    filters: FILTERS,
    filter: 'all',
    keyword: '',
    list: [],
    empty: true,
    batchMode: false,
    selected: {},
    selectedCount: 0,
    canManage: true,
    canCreate: true,
    canShelf: true,
    canViewCost: true,
    canViewMovements: true
  },

  onShow() {
    this.reload()
  },

  onPullDownRefresh() {
    const finish = () => {
      this.reload()
      wx.stopPullDownRefresh()
    }
    const task = sync.ready() ? sync.pullOnce() : null
    Promise.resolve(task).then(finish, finish)
  },

  reload() {
    const s = store.getState()
    const inv = store.inventorySummary()
    const kw = String(this.data.keyword || '').trim().toLowerCase()
    const filter = this.data.filter
    const selected = this.data.selected

    let list = s.goods.slice()

    if (filter === 'on') list = list.filter((g) => g.onShelf)
    else if (filter === 'off') list = list.filter((g) => !g.onShelf)
    else if (filter === 'out') list = list.filter((g) => g.stockEnabled && g.stock <= 0)

    if (kw) list = list.filter((g) => String(g.name).toLowerCase().indexOf(kw) >= 0)

    list.sort(
      (a, b) =>
        urgency(a) - urgency(b) ||
        (b.onShelf ? 1 : 0) - (a.onShelf ? 1 : 0) ||
        String(a.name).localeCompare(String(b.name))
    )

    const catMap = {}
    s.categories.forEach((c) => {
      catMap[c.id] = c.name
    })

    const rows = list.map((g) => ({
      id: g.id,
      name: g.name,
      unit: g.unit,
      catName: catMap[g.categoryId] || '',
      onShelf: g.onShelf !== false,
      stockEnabled: !!g.stockEnabled,
      stockText: String(g.stock),
      low: g.stockEnabled && g.stock <= 0,
      warn: g.stockEnabled && g.stock > 0 && g.lowStock > 0 && g.stock <= g.lowStock,
      valueText: (access.can('viewCost') || access.can('manageCost')) && g.inventoryCostKnown
        ? money.format(Math.max(0, g.stockValue || 0)) : '—',
      costText: (access.can('viewCost') || access.can('manageCost')) && g.inventoryCostKnown
        ? money.format(store.avgCostOf(g)) : '—',
      priceText: money.format(g.price),
      syncError: g.syncError || '',
      selected: !!selected[g.id]
    }))

    let selectedCount = 0
    rows.forEach((r) => {
      if (r.selected) selectedCount++
    })

    this.setData({
      summary: {
        valueText: access.can('viewCost') || access.can('manageCost') ? money.format(inv.value) : '—',
        sku: inv.sku,
        onShelf: inv.onShelf,
        offShelf: inv.offShelf,
        outOfStock: inv.outOfStock,
        lowStock: inv.lowStock,
        missingCost: inv.missingCost
      },
      list: rows,
      empty: rows.length === 0,
      selectedCount,
      canManage: access.canManageInventory(),
      canCreate: access.can('createProduct'),
      canShelf: access.can('manageShelf'),
      canViewCost: access.can('viewCost') || access.can('manageCost'),
      canViewMovements: access.can('viewMovements')
    })
  },

  /* ---------------------------- 筛选 ---------------------------- */

  onFilter(e) {
    this.setData({ filter: e.currentTarget.dataset.key }, () => this.reload())
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value }, () => this.reload())
  },

  /* ---------------------------- 批量 ---------------------------- */

  toggleBatch() {
    if (!access.guard('manageShelf', '未开放上下架权限')) return
    this.setData({ batchMode: !this.data.batchMode, selected: {} }, () => this.reload())
  },

  toggleAll() {
    const all = this.data.list.length > 0 && this.data.selectedCount === this.data.list.length
    const selected = {}
    if (!all) {
      this.data.list.forEach((r) => {
        selected[r.id] = true
      })
    }
    this.setData({ selected }, () => this.reload())
  },

  onToggleSelect(e) {
    const id = e.currentTarget.dataset.id
    const selected = Object.assign({}, this.data.selected)
    if (selected[id]) delete selected[id]
    else selected[id] = true
    this.setData({ selected }, () => this.reload())
  },

  batchOn() {
    this.applyBatch(true)
  },

  batchOff() {
    this.applyBatch(false)
  },

  applyBatch(on) {
    if (!access.guard('manageShelf', '未开放上下架权限')) return
    const ids = Object.keys(this.data.selected)
    if (!ids.length) {
      wx.showToast({ title: '先勾选商品', icon: 'none' })
      return
    }
    store.setShelfBatch(ids, on)
    store.flush()
    if (sync.ready()) sync.pushOnce()
    this.setData({ batchMode: false, selected: {} }, () => this.reload())
    wx.showToast({ title: on ? '已上架 ' + ids.length + ' 个' : '已下架 ' + ids.length + ' 个', icon: 'none' })
  },

  /* ---------------------------- 单行 ---------------------------- */

  onToggle(e) {
    if (!access.guard('manageShelf', '未开放上下架权限')) {
      this.reload()
      return
    }
    const id = e.currentTarget.dataset.id
    store.setShelf(id, e.detail.value)
    store.flush()
    if (sync.ready()) sync.pushOnce()
    this.reload()
  },

  onRow(e) {
    const id = e.currentTarget.dataset.id
    if (this.data.batchMode) {
      this.onToggleSelect(e)
      return
    }

    const g = store.findGoods(id)
    if (!g) return
    const self = this

    const actions = []
    if (access.can('restock') && access.can('manageCost')) actions.push({ name: '入库', key: 'restock' })
    if (access.can('stocktake')) actions.push({ name: '盘点', key: 'count' })
    if (access.can('manageCost')) actions.push({ name: '成本重估', key: 'revalue' })
    if (access.can('manageShelf')) actions.push({ name: g.onShelf ? '下架' : '上架', key: 'shelf' })
    if (access.can('viewMovements')) actions.push({ name: '库存流水', key: 'logs' })
    if (access.can('editProduct') || access.can('manageCost') || access.can('manageTracking')) {
      actions.push({ name: '编辑商品', key: 'edit' })
    }
    if (!actions.length) {
      wx.showToast({ title: '暂无可执行的库存操作', icon: 'none' })
      return
    }

    wx.showActionSheet({
      itemList: actions.map((action) => action.name),
      success(res) {
        const selected = actions[res.tapIndex] && actions[res.tapIndex].key
        if (selected === 'restock') {
          wx.navigateTo({ url: '/pages/warehouse/stock?mode=restock&id=' + id })
        } else if (selected === 'count') {
          wx.navigateTo({ url: '/pages/warehouse/stock?mode=count&id=' + id })
        } else if (selected === 'revalue') {
          wx.navigateTo({ url: '/pages/warehouse/stock?mode=revalue&id=' + id })
        } else if (selected === 'shelf') {
          store.setShelf(id, !g.onShelf)
          store.flush()
          if (sync.ready()) sync.pushOnce()
          self.reload()
        } else if (selected === 'logs') {
          wx.navigateTo({ url: '/pages/warehouse/logs?id=' + id })
        } else if (selected === 'edit') {
          wx.navigateTo({ url: '/pages/goods/edit?id=' + id })
        }
      }
    })
  },

  noop() {},

  /* ---------------------------- 入口 ---------------------------- */

  goLogs() {
    if (!access.guard('viewMovements', '未开放库存流水权限')) return
    wx.navigateTo({ url: '/pages/warehouse/logs' })
  },

  goStats() {
    wx.navigateTo({ url: '/pages/warehouse/stats' })
  },

  /** 新建商品，存完直接进这个商品的入库表单 */
  goAddGoods() {
    if (!access.guard('createProduct', '未开放新建商品权限')) return
    wx.navigateTo({ url: '/pages/goods/edit?then=restock' })
  }
})
