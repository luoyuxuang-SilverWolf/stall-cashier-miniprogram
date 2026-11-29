const store = require('../../core/store')
const money = require('../../core/money')
const access = require('../../core/access')

const DAY = 86400000

Page({
  data: {
    valueText: '0.00',
    sku: 0,
    onShelf: 0,
    offShelf: 0,
    outOfStock: 0,
    lowStock: 0,
    missingCost: false,
    purchaseText: '0.00',
    canViewCost: true,
    canViewMovements: true,
    cats: [],
    slow: [],
    slowEmpty: true
  },

  onShow() {
    this.reload()
  },

  reload() {
    const inv = store.inventorySummary()
    const cats = store.inventoryByCategory()
    const slow = store.slowMovers(30, 6)

    let maxValue = 0
    cats.forEach((c) => {
      if (c.value > maxValue) maxValue = c.value
    })
    if (!maxValue) maxValue = 1

    // 近 7 天进货金额
    const since = Date.now() - 7 * DAY
    let purchase = 0
    store.getLogs({ type: 'restock' }).forEach((l) => {
      if (l.createdAt >= since) purchase += Math.abs(l.amount || 0)
    })

    this.setData({
      canViewCost: access.can('viewCost') || access.can('manageCost'),
      canViewMovements: access.can('viewMovements'),
      valueText: money.format(inv.value),
      sku: inv.sku,
      onShelf: inv.onShelf,
      offShelf: inv.offShelf,
      outOfStock: inv.outOfStock,
      lowStock: inv.lowStock,
      missingCost: inv.missingCost > 0,
      purchaseText: money.format(purchase),
      cats: cats.map((c) => ({
        id: c.id,
        name: c.name,
        valueText: money.format(c.value),
        qtyText: String(Math.round(c.qty * 100) / 100),
        missingCost: c.missingCost > 0,
        w: Math.max(3, Math.round((c.value / maxValue) * 100))
      })),
      slow: slow.map((g) => ({
        id: g.id,
        name: g.name,
        stockText: String(g.stock),
        unit: g.unit,
        valueText: g.costKnown ? money.format(g.value) : '—',
        costKnown: g.costKnown
      })),
      slowEmpty: slow.length === 0
    })
  },

  goLogs() {
    if (!access.guard('viewMovements', '店长未开放库存流水权限')) return
    wx.navigateTo({ url: '/pages/warehouse/logs' })
  }
})
