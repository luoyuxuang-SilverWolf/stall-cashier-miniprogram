const store = require('../../core/store')
const money = require('../../core/money')
const access = require('../../core/access')
const sync = require('../../core/sync')

Page({
  data: {
    isEdit: false,
    name: '',
    priceText: '',
    costText: '',
    unit: '件',
    stockText: '0',
    stockEnabled: true,
    onShelf: true,
    lowStockText: '5',
    favorite: false,
    catNames: [],
    categoryIds: [],
    catIndex: 0,
    categoryId: '',
    showNewCat: false,
    saving: false,
    isTeam: false,
    willRestock: false,
    canEditBase: true,
    canManageCost: true,
    canViewCost: true,
    canManageShelf: true,
    canManageTracking: true,
    canManageCategory: true,
    canDelete: true
  },

  onLoad(options) {
    const editing = !!(options && options.id)
    if (editing ? !(access.can('editProduct') || access.can('manageCost') ||
        access.can('manageTracking') || access.can('manageShelf') ||
        access.can('deleteProduct')) : !access.can('createProduct')) {
      wx.showToast({ title: '未开放商品操作权限', icon: 'none' })
      wx.navigateBack()
      return
    }
    this.id = options && options.id ? options.id : ''
    this.thenRestock = !!options && options.then === 'restock' &&
      access.can('restock') && access.can('manageCost')
    this._newCatName = ''

    const g = this.id ? store.findGoods(this.id) : null
    this.setData({ isTeam: access.isTeam(), willRestock: this.thenRestock,
      canEditBase: !editing || access.can('editProduct'),
      canManageCost: access.can('manageCost'),
      canViewCost: access.can('viewCost') || access.can('manageCost'),
      canManageShelf: access.can('manageShelf'),
      canManageTracking: access.can('manageTracking'),
      canManageCategory: access.can('manageCategory'),
      canDelete: access.can('deleteProduct') })

    if (g) {
      this.setData({
        isEdit: true,
        name: g.name,
        priceText: money.toInput(g.price),
        costText: g.cost === null ? '' : money.toInput(g.cost),
        unit: g.unit || '件',
        stockText: String(g.stock),
        stockEnabled: !!g.stockEnabled,
        onShelf: g.onShelf !== false,
        lowStockText: String(g.lowStock === undefined ? 5 : g.lowStock),
        favorite: !!g.favorite
      })
      this.syncCats(g.categoryId)
      wx.setNavigationBarTitle({ title: '编辑商品' })
    } else {
      this.syncCats('')
      wx.setNavigationBarTitle({ title: '添加商品' })
    }
  },

  /**
   * 分类的唯一真相是 categoryId，catIndex 只是给 picker 展示用。
   * 不靠数组下标存状态，避免分类增删后错位。
   */
  syncCats(categoryId) {
    const cats = store.getState().categories
    const ids = cats.map((c) => c.id)
    const names = cats.map((c) => c.name)

    let cid = categoryId || ''
    let idx = ids.indexOf(cid)
    if (idx < 0) {
      idx = 0
      cid = ids[0] || 'cat_default'
    }

    this.setData({
      catNames: names,
      categoryIds: ids,
      catIndex: idx,
      categoryId: cid
    })
  },

  onField(e) {
    const field = e.currentTarget.dataset.field
    const patch = {}
    patch[field] = e.detail.value
    this.setData(patch)
  },

  onCatChange(e) {
    const idx = Number(e.detail.value)
    const ids = this.data.categoryIds || []
    this.setData({ catIndex: idx, categoryId: ids[idx] || 'cat_default' })
  },

  onStockToggle(e) {
    this.setData({ stockEnabled: e.detail.value })
  },

  onShelfToggle(e) {
    this.setData({ onShelf: e.detail.value })
  },

  onFavToggle(e) {
    this.setData({ favorite: e.detail.value })
  },

  toggleNewCat() {
    if (!access.guard('manageCategory', '未开放分类管理权限')) return
    this._newCatName = ''
    this.setData({ showNewCat: !this.data.showNewCat })
  },

  onNewCatInput(e) {
    // 不写回 data：中文输入法下每敲一下就 setData 会把候选词打断
    this._newCatName = e.detail.value
  },

  /** 键盘「完成」和「添加」按钮都走这里 */
  confirmNewCat(e) {
    if (!access.guard('manageCategory', '未开放分类管理权限')) return
    const typed =
      e && e.detail && typeof e.detail.value === 'string' ? e.detail.value : this._newCatName
    const name = String(typed || '').trim()

    if (!name) {
      wx.showToast({ title: '先输入分类名', icon: 'none' })
      return
    }

    const existed = store.getState().categories.filter((c) => c.name === name)[0]
    if (existed) {
      this._newCatName = ''
      this.setData({ showNewCat: false })
      this.syncCats(existed.id)
      wx.showToast({ title: '已选用「' + name + '」', icon: 'none' })
      return
    }

    const c = store.addCategory(name)
    if (!c) {
      wx.showToast({ title: '创建失败，再试一次', icon: 'none' })
      return
    }

    this._newCatName = ''
    this.setData({ showNewCat: false })
    this.syncCats(c.id)
    store.flush()
    if (sync.ready()) sync.pushOnce()
    wx.showToast({ title: '已新增分类「' + name + '」', icon: 'none' })
  },

  onSave() {
    if (this.data.saving) return
    const currentGoods = this.id ? store.findGoods(this.id) : null
    if (this.id && !(access.can('editProduct') || access.can('manageCost') ||
        access.can('manageTracking') || access.can('manageShelf'))) return

    const name = String(this.data.name).trim()
    if (!name) {
      wx.showToast({ title: '给商品起个名字', icon: 'none' })
      return
    }

    const parsedPrice = money.parseInput(this.data.priceText, { maxFen: 999999 })
    const costRaw = String(this.data.costText).trim()
    const parsedCost = money.parseInput(costRaw, { allowEmpty: true, maxFen: 999999 })
    if (!parsedPrice.ok) {
      wx.showToast({ title: '售价应为 0–9999.99 元', icon: 'none' })
      return
    }
    if (!parsedCost.ok) {
      wx.showToast({ title: '成本价应为 0–9999.99 元', icon: 'none' })
      return
    }
    const price = parsedPrice.value
    const cost = parsedCost.empty ? null : parsedCost.value
    const stock = parseFloat(this.data.stockText)
    const lowStock = parseFloat(this.data.lowStockText)
    const catId = this.data.categoryId || 'cat_default'

    if (!Number.isInteger(lowStock) || lowStock < 0) {
      wx.showToast({ title: '缺货提醒只支持非负整数', icon: 'none' })
      return
    }
    if (
      !this.data.isTeam &&
      !this.data.isEdit &&
      !this.data.willRestock &&
      (!Number.isInteger(stock) || stock < 0)
    ) {
      wx.showToast({ title: '当前库存只支持非负整数', icon: 'none' })
      return
    }

    const payload = {
      name,
      price,
      cost,
      unit: String(this.data.unit || '件').trim() || '件',
      stockEnabled: this.data.stockEnabled,
      lowStock,
      onShelf: this.data.onShelf,
      favorite: this.data.favorite,
      categoryId: catId
    }
    if (currentGoods) {
      if (!access.can('editProduct')) {
        ;['name', 'price', 'unit', 'lowStock', 'favorite', 'categoryId'].forEach((key) => {
          payload[key] = currentGoods[key]
        })
      }
      if (!access.can('manageCost')) payload.cost = currentGoods.cost
      if (!access.can('manageShelf')) payload.onShelf = currentGoods.onShelf
      if (!access.can('manageTracking')) payload.stockEnabled = currentGoods.stockEnabled
    } else {
      if (!access.can('manageCost')) payload.cost = null
      if (!access.can('manageShelf')) payload.onShelf = true
      if (!access.can('manageTracking')) payload.stockEnabled = true
    }
    if (!this.data.isTeam && !this.data.isEdit) {
      payload.stock = this.data.willRestock ? 0 : stock
    }

    this.setData({ saving: true })

    let goodsId = this.id

    if (this.id) {
      store.updateGoods(this.id, payload)
    } else {
      const created = store.addGoods(payload)
      goodsId = created ? created.id : ''
    }

    if (!goodsId) {
      this.setData({ saving: false })
      wx.showToast({ title: '保存失败', icon: 'none' })
      return
    }

    store.flush()
    this.finishSave(goodsId)
  },

  finishSave(goodsId) {
    const done = () => {
      wx.showToast({ title: '已保存', icon: 'none' })
      if (this.thenRestock && goodsId) {
        setTimeout(() => {
          wx.redirectTo({ url: '/pages/warehouse/stock?mode=restock&id=' + goodsId })
        }, 250)
        return
      }
      setTimeout(() => wx.navigateBack(), 300)
    }

    if (!sync.ready()) {
      done()
      return
    }

    wx.showLoading({ title: '同步中' })
    sync.pushOnce().then((ok) => {
      wx.hideLoading()
      const current = store.findGoods(goodsId)
      if (!ok || (current && current.dirty)) {
        this.setData({ saving: false })
        wx.showModal({
          title: '云端保存失败',
          content: sync.status().lastError || '请检查网络后重试，商品尚未提交到共享摊位。',
          showCancel: false
        })
        return
      }
      done()
    })
  },

  onDelete() {
    if (!access.guard('deleteProduct', '未开放删除商品权限')) return
    const self = this
    wx.showModal({
      title: '删除商品',
      content: '删除后不影响已完成的订单，确定吗？',
      confirmColor: '#E5484D',
      success(res) {
        if (!res.confirm) return
        store.removeGoods(self.id)
        store.flush()
        if (sync.ready()) {
          wx.showLoading({ title: '删除中' })
          sync.pushOnce().then((ok) => {
            wx.hideLoading()
            if (!ok) {
              wx.showModal({
                title: '云端删除失败',
                content: sync.status().lastError || '请稍后重试',
                showCancel: false
              })
              return
            }
            wx.navigateBack()
          })
        } else {
          wx.navigateBack()
        }
      }
    })
  }
})
