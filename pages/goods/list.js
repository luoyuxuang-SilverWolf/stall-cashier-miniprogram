const store = require('../../core/store')
const money = require('../../core/money')
const access = require('../../core/access')

Page({
  data: {
    groups: [],
    keyword: '',
    empty: true,
    total: 0,
    canManage: true,
    canCreate: true,
    canViewCost: true
  },

  onShow() {
    this.reload()
  },

  reload() {
    const s = store.getState()
    const kw = String(this.data.keyword || '').trim().toLowerCase()

    let goods = s.goods.slice()
    if (kw) {
      goods = goods.filter((g) => String(g.name || '').toLowerCase().indexOf(kw) >= 0)
    }

    const catMap = {}
    s.categories.forEach((c) => {
      catMap[c.id] = c.name
    })

    const groups = []
    const map = {}

    goods.forEach((g) => {
      const cid = g.categoryId || 'cat_default'
      if (!map[cid]) {
        map[cid] = { id: cid, name: catMap[cid] || '未分类', items: [] }
        groups.push(map[cid])
      }
      map[cid].items.push({
        id: g.id,
        name: g.name,
        priceText: money.format(g.price),
        costText: !(access.can('viewCost') || access.can('manageCost')) ? '' : g.cost === null ? '未填成本' : money.format(g.cost),
        hasCost: (access.can('viewCost') || access.can('manageCost')) && g.cost !== null,
        stockEnabled: !!g.stockEnabled,
        stockText: String(g.stock),
        low: g.stockEnabled && Number(g.stock) <= 0,
        onShelf: g.onShelf !== false,
        unit: g.unit,
        favorite: !!g.favorite
      })
    })

    this.setData({
      groups,
      empty: goods.length === 0,
      total: goods.length,
      canManage: access.can('editProduct') || access.can('manageCost') ||
        access.can('manageTracking') || access.can('manageShelf') || access.can('deleteProduct'),
      canCreate: access.can('createProduct'),
      canViewCost: access.can('viewCost') || access.can('manageCost')
    })
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value }, () => this.reload())
  },

  goEdit(e) {
    if (!access.can('editProduct') && !access.can('manageCost') &&
        !access.can('manageTracking') && !access.can('manageShelf') &&
        !access.can('deleteProduct')) {
      access.guard('editProduct', '未开放编辑商品权限')
      return
    }
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: '/pages/goods/edit?id=' + id })
  },

  addGoods() {
    if (!access.guard('createProduct', '未开放新建商品权限')) return
    wx.navigateTo({ url: '/pages/goods/edit' })
  }
})
