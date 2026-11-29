const store = require('../../core/store')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const sync = require('../../core/sync')
const access = require('../../core/access')

const MODE_NAMES = { restock: '入库', count: '盘点', revalue: '成本重估' }

Page({
  data: {
    mode: 'restock',
    modeName: '入库',
    picked: null,
    keyword: '',
    list: [],
    qtyText: '',
    priceText: '',
    valueText: '',
    remark: '',
    previewText: '',
    previewSub: '',
    submitText: '确认入库',
    submitting: false
  },

  onLoad(options) {
    const mode = options.mode === 'count' || options.mode === 'revalue' ? options.mode : 'restock'
    const key = mode === 'restock' ? 'restock' : mode === 'count' ? 'stocktake' : 'manageCost'
    if (!access.guard(key, '未开放该库存操作权限') ||
        (mode === 'restock' && !access.guard('manageCost', '入库需要成本修改权限'))) {
      wx.navigateBack()
      return
    }
    const modeName = MODE_NAMES[mode]
    this.fromPicker = !options.id
    this.setData({
      mode,
      modeName,
      submitText: '确认' + modeName
    })
    wx.setNavigationBarTitle({ title: modeName })

    if (options.id) {
      this.pick(options.id)
    } else {
      this.reloadList()
    }
  },

  onShow() {
    if (!this.data.picked) this.reloadList()
  },

  reloadList() {
    const s = store.getState()
    const kw = String(this.data.keyword || '').trim().toLowerCase()
    let list = s.goods.slice()
    if (kw) list = list.filter((g) => String(g.name).toLowerCase().indexOf(kw) >= 0)
    list.sort((a, b) => String(a.name).localeCompare(String(b.name)))

    this.setData({
      list: list.map((g) => ({
        id: g.id,
        name: g.name,
        unit: g.unit,
        stockText: String(g.stock),
        costText: money.format(store.avgCostOf(g))
      }))
    })
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value }, () => this.reloadList())
  },

  pick(id) {
    const g = store.findGoods(id)
    if (!g) return

    this.operationId = ''
    this.localDone = false
    const avg = store.avgCostOf(g)

    this.setData(
      {
        picked: {
          id: g.id,
          name: g.name,
          unit: g.unit,
          stock: g.stock,
          stockText: String(g.stock),
          avgText: g.inventoryCostKnown ? money.format(avg) : '—',
          valueText: g.inventoryCostKnown ? money.format(Math.max(0, g.stockValue || 0)) : '—',
          costKnown: !!g.inventoryCostKnown
        },
        qtyText: this.data.mode === 'count' ? String(g.stock) : '',
        priceText: money.format(avg),
        valueText: money.format(Math.max(0, g.stockValue || 0)),
        remark: ''
      },
      () => this.computePreview()
    )
  },

  onPick(e) {
    this.pick(e.currentTarget.dataset.id)
  },

  onEdit(e) {
    if (!access.guard('editProduct', '未开放编辑商品权限')) return
    wx.navigateTo({ url: '/pages/goods/edit?id=' + e.currentTarget.dataset.id })
  },

  backToList() {
    this.setData({ picked: null, qtyText: '', remark: '' }, () => this.reloadList())
  },

  /** 完成一次操作后离开：从仓库进来的直接回仓库，从选择列表进来的回列表 */
  goBack() {
    if (this.submittingNow) return
    if (this.fromPicker) {
      this.backToList()
      return
    }
    const pages = getCurrentPages()
    if (pages.length > 1) {
      wx.navigateBack()
    } else {
      wx.switchTab({ url: '/pages/warehouse/index' })
    }
  },

  onQtyInput(e) {
    this.operationId = ''
    this.setData({ qtyText: e.detail.value }, () => this.computePreview())
  },

  onPriceInput(e) {
    this.operationId = ''
    this.setData({ priceText: e.detail.value }, () => this.computePreview())
  },

  onValueInput(e) {
    this.operationId = ''
    this.setData({ valueText: e.detail.value }, () => this.computePreview())
  },

  onRemark(e) {
    this.operationId = ''
    this.setData({ remark: e.detail.value })
  },

  getOperationId() {
    if (!this.operationId) {
      this.operationId =
        'inv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
    }
    return this.operationId
  },

  computePreview() {
    const p = this.data.picked
    if (!p) return

    if (this.data.mode === 'revalue') {
      const parsed = money.parseInput(this.data.valueText, { maxFen: 999999999 })
      const value = parsed.value
      const g = store.findGoods(p.id)
      if (!parsed.ok || !g || (g.stock <= 0 && value !== 0)) {
        this.setData({ previewText: '', previewSub: '' })
        return
      }
      const before = Math.max(0, g.stockValue || 0)
      const avg = g.stock > 0 ? Math.round(value / g.stock) : 0
      const delta = value - before
      this.setData({
        previewText: '重估后库存总成本 ¥' + money.format(value),
        previewSub:
          '单位成本约 ¥' + money.format(avg) + ' · ' + (delta >= 0 ? '增加 ¥' : '减少 ¥') + money.format(Math.abs(delta))
      })
      return
    }

    const qty = Number(this.data.qtyText)
    if (isNaN(qty)) {
      this.setData({ previewText: '', previewSub: '' })
      return
    }

    if (this.data.mode === 'restock') {
      const parsedPrice = money.parseInput(this.data.priceText, { maxFen: 999999 })
      if (!parsedPrice.ok) {
        this.setData({ previewText: '', previewSub: '' })
        return
      }
      const price = parsedPrice.value
      const g = store.findGoods(p.id)
      const stockValue = g ? g.stockValue || 0 : 0
      const newStock = p.stock + qty
      const newValue = stockValue + Math.round(qty * price)
      const newAvg = newStock > 0 ? Math.round(newValue / newStock) : price

      this.setData({
        previewText: '入库后库存 ' + newStock + ' ' + p.unit,
        previewSub: '加权平均成本 ¥' + money.format(newAvg)
      })
    } else {
      const delta = qty - p.stock
      const avg = store.findGoods(p.id) ? store.avgCostOf(store.findGoods(p.id)) : 0
      const sign = delta > 0 ? '盘盈 +' : delta < 0 ? '盘亏 ' : '无差异 '
      this.setData({
        previewText: delta === 0 ? '库存一致' : sign + Math.abs(delta) + ' ' + p.unit,
        previewSub: '按均价 ¥' + money.format(avg) + ' 计 ' + money.format(Math.abs(delta) * avg)
      })
    }
  },

  onSubmit() {
    if (this.submittingNow || this.localDone) return
    const p = this.data.picked
    if (!p) return

    if (this.data.mode === 'revalue') {
      this.submitRevalue(p)
      return
    }

    const qty = Number(this.data.qtyText)
    if (!Number.isFinite(qty)) {
      wx.showToast({ title: '请输入数量', icon: 'none' })
      return
    }
    if (!Number.isInteger(qty)) {
      wx.showToast({ title: '数量只支持整数', icon: 'none' })
      return
    }

    const isRestock = this.data.mode === 'restock'

    if (isRestock && qty <= 0) {
      wx.showToast({ title: '数量要大于 0', icon: 'none' })
      return
    }
    if (isRestock && p.stock + qty > 9999) {
      wx.showToast({ title: '入库后库存不能超过 9999', icon: 'none' })
      return
    }
    if (isRestock && !money.parseInput(this.data.priceText, { maxFen: 999999 }).ok) {
      wx.showToast({ title: '进货单价应为 0–9999.99 元', icon: 'none' })
      return
    }
    if (!isRestock && qty < 0) {
      wx.showToast({ title: '库存不能是负数', icon: 'none' })
      return
    }

    // 多人版的库存由服务端事务管，本地不动
    if (store.getMode() === 'team') {
      this.submitToCloud(p, qty, isRestock)
      return
    }

    let r = null
    this.localDone = true

    if (isRestock) {
      r = store.restock(p.id, qty, money.toFen(this.data.priceText), this.data.remark)
      if (!r) {
        this.localDone = false
        wx.showToast({ title: '入库失败', icon: 'none' })
        return
      }
      store.flush()
      wx.showToast({ title: '已入库 +' + qty, icon: 'none' })
    } else {
      r = store.countStock(p.id, qty, this.data.remark)
      if (!r) {
        this.localDone = false
        wx.showToast({ title: '库存没有变化', icon: 'none' })
        return
      }
      store.flush()
      wx.showToast({ title: '已按实际库存调整', icon: 'none' })
    }

    this.goBack()
  },

  submitRevalue(p) {
    const parsedValue = money.parseInput(this.data.valueText, { maxFen: 999999999 })
    const totalValue = parsedValue.value
    const reason = String(this.data.remark || '').trim()
    if (!parsedValue.ok) {
      wx.showToast({ title: '请输入正确的库存总成本', icon: 'none' })
      return
    }
    if (p.stock <= 0 && totalValue !== 0) {
      wx.showToast({ title: '零库存的总成本只能为 0', icon: 'none' })
      return
    }
    if (!reason) {
      wx.showToast({ title: '请填写重估原因', icon: 'none' })
      return
    }

    if (store.getMode() === 'team') {
      this.submitRevalueToCloud(p, totalValue, reason)
      return
    }

    this.localDone = true
    const result = store.revalueStock(p.id, totalValue, reason)
    if (!result) {
      this.localDone = false
      wx.showToast({ title: '库存成本没有变化', icon: 'none' })
      return
    }
    store.flush()
    wx.showToast({ title: '成本已重估', icon: 'none' })
    this.goBack()
  },

  submitRevalueToCloud(p, totalValue, reason) {
    const self = this
    this.submittingNow = true
    this.setData({ submitting: true })
    wx.showLoading({ title: '提交中' })
    cloud
      .call('checkout', {
        action: 'revalue',
        clientOperationId: this.getOperationId(),
        goodsId: p.id,
        totalValue,
        reason
      })
      .then(() => {
        const done = () => {
          self.submittingNow = false
          self.setData({ submitting: false })
          wx.hideLoading()
          wx.showToast({ title: '成本已重估', icon: 'none' })
          self.goBack()
        }
        if (sync.ready()) sync.pullOnce().then(done, done)
        else done()
      })
      .catch((e) => {
        self.submittingNow = false
        self.setData({ submitting: false })
        wx.hideLoading()
        wx.showModal({
          title: '提交失败',
          content: String((e && e.message) || e),
          showCancel: false
        })
      })
  },

  submitToCloud(p, qty, isRestock) {
    const self = this

    const payload = isRestock
      ? {
          action: 'restock',
          clientOperationId: this.getOperationId(),
          goodsId: p.id,
          qty,
          unitPrice: money.toFen(this.data.priceText),
          remark: String(this.data.remark || '').trim()
        }
      : {
          action: 'adjust',
          clientOperationId: this.getOperationId(),
          goodsId: p.id,
          actualQty: qty,
          remark: String(this.data.remark || '').trim()
        }

    this.submittingNow = true
    this.setData({ submitting: true })
    wx.showLoading({ title: '提交中' })

    cloud
      .call('checkout', payload)
      .then((data) => {
        if (!isRestock && data && data.changed === false) {
          self.submittingNow = false
          self.setData({ submitting: false })
          wx.hideLoading()
          wx.showToast({ title: '库存没有变化', icon: 'none' })
          return
        }

        const done = () => {
          self.submittingNow = false
          self.setData({ submitting: false })
          wx.hideLoading()
          wx.showToast({
            title: isRestock ? '已入库 +' + qty : '已按实际库存调整',
            icon: 'none'
          })
          self.goBack()
        }

        // 等库存拉回来再回去，避免仓库页显示旧数字
        if (sync.ready()) sync.pullOnce().then(done, done)
        else done()
      })
      .catch((e) => {
        self.submittingNow = false
        self.setData({ submitting: false })
        wx.hideLoading()
        wx.showModal({
          title: '提交失败',
          content: String((e && e.message) || e),
          showCancel: false
        })
      })
  }
})
