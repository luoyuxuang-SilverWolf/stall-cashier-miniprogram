const store = require('../../core/store')
const calc = require('../../core/calc')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const cloudSync = require('../../core/sync')

const PALETTE = ['#FFB37A', '#8FD3C7', '#9BB8F0', '#F2A0A0', '#C6B5F0', '#F5CF7A', '#A8D08D', '#F3B0D0']

function hueOf(name) {
  let n = 0
  const s = String(name || '')
  for (let i = 0; i < s.length; i++) n += s.charCodeAt(i)
  return PALETTE[n % PALETTE.length]
}

Page({
  data: {
    shopName: '我的摊位',
    categories: [],
    activeCat: 'all',
    goods: [],
    hasGoods: false,
    filtered: true,
    noSellable: false,
    hiddenCount: 0,
    isTeam: false,
    teamBound: false,
    hangLabel: '挂单',
    cartCount: 0,
    cartAmountText: '0.00',
    cartDiscountText: '',
    cartItems: [],
    cartShow: false,
    editorShow: false,
    editorLine: null,
    hangCount: 0,
    hangShow: false,
    hangs: [],
    searchShow: false,
    keyword: ''
  },

  onLoad() {
    this.unsub = store.subscribe(() => this.sync())
    this.sync()
  },

  onShow() {
    this.sync()
  },

  onPullDownRefresh() {
    const finish = () => {
      this.sync()
      wx.stopPullDownRefresh()
    }
    const task = cloudSync.ready() ? cloudSync.pullOnce() : null
    Promise.resolve(task).then(finish, finish)
  },

  onUnload() {
    if (this.unsub) this.unsub()
  },

  /* ---------------------------- 渲染 ---------------------------- */

  sync() {
    const s = store.getState()
    const cart = s.cart.items
    const result = calc.calcOrder({ items: cart })

    const qtyMap = {}
    cart.forEach((it) => {
      qtyMap[it.goodsId] = calc.roundQty((qtyMap[it.goodsId] || 0) + it.qty)
    })

    const categories = [{ id: 'all', name: '全部' }].concat(
      s.categories.map((c) => ({ id: c.id, name: c.name }))
    )

    const kw = String(this.data.keyword || '').trim().toLowerCase()

    // 只卖「已上架 且 有货」的商品
    const allSellable = s.goods.filter((g) => store.isSellable(g))

    let list = allSellable
    if (this.data.activeCat !== 'all') {
      list = list.filter((g) => g.categoryId === this.data.activeCat)
    }
    if (kw) {
      list = list.filter((g) => String(g.name || '').toLowerCase().indexOf(kw) >= 0)
    }
    list = list
      .slice()
      .sort(
        (a, b) =>
          (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || (a.sort || 0) - (b.sort || 0)
      )

    const goods = list.map((g) => ({
      id: g.id,
      name: g.name,
      priceText: money.format(g.price),
      qty: qtyMap[g.id] || 0,
      unit: g.unit,
      soldOut: g.stockEnabled && Number(g.stock) <= 0,
      initial: String(g.name || '?').slice(0, 1),
      hue: hueOf(g.name)
    }))

    const cartItems = result.items.map((it) => ({
      key: it.key,
      name: it.name,
      unit: it.unit,
      qty: it.qty,
      priceText: money.format(it.price),
      amountText: money.format(it.subtotal),
      discountLabel: calc.discountLabel(it.discountType, it.discountValue)
    }))

    const hangs = s.hangs.map((h) => {
      const r = calc.calcOrder({ items: h.items })
      return {
        id: h.id,
        label: h.label,
        count: r.itemCount,
        amountText: money.format(r.subtotal)
      }
    })

    this.setData({
      shopName: s.shop.name,
      categories,
      goods,
      hasGoods: s.goods.length > 0,
      filtered: list.length > 0,
      noSellable: allSellable.length === 0,
      hiddenCount: s.goods.length - allSellable.length,
      isTeam: store.getMode() === 'team',
      teamBound: store.getMode() === 'team' && !!cloud.getShopId(),
      hangLabel: store.getMode() === 'team' ? '本机挂单' : '挂单',
      cartCount: result.itemCount,
      cartAmountText: money.format(result.subtotal),
      cartDiscountText: result.itemDiscount > 0 ? money.format(result.itemDiscount) : '',
      cartItems,
      hangCount: s.hangs.length,
      hangs
    })
  },

  tap() {
    const s = store.getState()
    if (!s.shop.settings.vibrate) return
    try {
      wx.vibrateShort({ type: 'light', fail() {} })
    } catch (e) {}
  },

  toast(title) {
    wx.showToast({ title, icon: 'none' })
  },

  /* ---------------------------- 分类与搜索 ---------------------------- */

  onCat(e) {
    const id = e.currentTarget.dataset.id
    if (id === this.data.activeCat) return
    this.setData({ activeCat: id }, () => this.sync())
  },

  toggleSearch() {
    const show = !this.data.searchShow
    this.setData({ searchShow: show, keyword: '' }, () => this.sync())
  },

  onSearchInput(e) {
    this.setData({ keyword: e.detail.value }, () => this.sync())
  },

  clearSearch() {
    this.setData({ keyword: '' }, () => this.sync())
  },

  /* ---------------------------- 加购 ---------------------------- */

  onAdd(e) {
    const id = e.currentTarget.dataset.id
    const r = store.addToCart(id)
    if (!r.ok) {
      wx.showToast({ title: r.message, icon: 'none' })
      return
    }
    this.tap()
  },

  onLongPress(e) {
    const id = e.currentTarget.dataset.id
    let line = store.getState().cart.items.filter((it) => it.goodsId === id)[0]

    if (!line) {
      const r = store.addToCart(id)
      if (!r.ok) {
        wx.showToast({ title: r.message, icon: 'none' })
        return
      }
      line = r.line
    }

    if (!line) return
    this.tap()
    this.openEditor(line.key)
  },

  /* ---------------------------- 编辑单行 ---------------------------- */

  openEditor(key) {
    const line = store.getState().cart.items.filter((it) => it.key === key)[0]
    if (!line) return
    this.setData({
      editorLine: {
        key: line.key,
        name: line.name,
        unit: line.unit,
        qty: line.qty,
        price: line.price,
        cost: line.cost,
        discountType: line.discountType,
        discountValue: line.discountValue
      },
      editorShow: true
    })
  },

  onEditorClose() {
    this.setData({ editorShow: false })
  },

  onEditorConfirm(e) {
    const p = e.detail
    store.updateLine(p.key, {
      qty: p.qty,
      price: p.price,
      discountType: p.discountType,
      discountValue: p.discountValue
    })
    this.setData({ editorShow: false })
  },

  onEditorRemove(e) {
    store.removeLine(e.detail.key)
    this.setData({ editorShow: false })
  },

  /* ---------------------------- 购物车 ---------------------------- */

  openCart() {
    if (!this.data.cartCount) return
    this.setData({ cartShow: true })
  },

  onCartClose() {
    this.setData({ cartShow: false })
  },

  onCartClear() {
    const self = this
    wx.showModal({
      title: '清空当前订单',
      content: '将删除购物车里全部商品，确定吗？',
      confirmColor: '#E5484D',
      success(res) {
        if (res.confirm) {
          store.clearCart()
          self.setData({ cartShow: false, cartCount: 0 })
        }
      }
    })
  },

  onCartInc(e) {
    store.incLine(e.detail.key)
    this.tap()
  },

  onCartDec(e) {
    store.decLine(e.detail.key)
    this.tap()
  },

  onCartEdit(e) {
    this.openEditor(e.detail.key)
  },

  onCartSubmit() {
    this.goCheckout()
  },

  /* ---------------------------- 挂单 ---------------------------- */

  onHang() {
    if (!this.data.cartCount) {
      this.toast('先选商品再挂单')
      return
    }
    store.hangCart()
    this.toast('已挂单')
  },

  openHangs() {
    if (!store.getState().hangs.length) {
      this.toast('暂无挂单')
      return
    }
    this.setData({ hangShow: true })
  },

  closeHangs() {
    this.setData({ hangShow: false })
  },

  noop() {},

  onResume(e) {
    const id = e.currentTarget.dataset.id
    store.resumeHang(id)
    this.setData({ hangShow: false })
    this.toast('已取回')
  },

  onDropHang(e) {
    const id = e.currentTarget.dataset.id
    const self = this
    wx.showModal({
      title: '删除挂单',
      content: '这单商品会被丢弃，确定吗？',
      confirmColor: '#E5484D',
      success(res) {
        if (res.confirm) {
          store.dropHang(id)
          if (!store.getState().hangs.length) self.setData({ hangShow: false })
        }
      }
    })
  },

  /* ---------------------------- 跳转 ---------------------------- */

  goCheckout() {
    if (!this.data.cartCount) {
      this.toast('还没有选商品')
      return
    }
    this.setData({ cartShow: false, editorShow: false })
    wx.navigateTo({ url: '/pages/checkout/index' })
  },

  goWarehouse() {
    wx.switchTab({ url: '/pages/warehouse/index' })
  },

  goMine() {
    wx.switchTab({ url: '/pages/mine/index' })
  },

  onLoadDemo() {
    store.loadDemo()
    this.toast('已添加示例商品')
  }
})
