const store = require('../../core/store')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const sync = require('../../core/sync')
const access = require('../../core/access')

const PAY_NAME = {
  wechat: '微信',
  alipay: '支付宝',
  cash: '现金',
  credit: '赊账',
  gift: '赠送'
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n
}

function dateText(ts) {
  const d = new Date(ts)
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes())
  )
}

function maskPhone(phone) {
  const value = String(phone || '')
  return /^\d{11}$/.test(value) ? value.slice(0, 3) + '****' + value.slice(7) : value
}

Page({
  data: {
    exists: true,
    order: null
  },

  onLoad(options) {
    this.id = options.id
    this.reload()
  },

  reload() {
    this.setData({ canViewCost: access.can('viewCost') || access.can('manageCost') })
    const cached = store.findOrder(this.id)
    if (store.getMode() === 'team') {
      if (cached) this.renderOrder(cached)
      const token = (this._loadToken || 0) + 1
      this._loadToken = token
      return cloud.call('sync', { action: 'orderDetail', orderId: this.id })
        .then((data) => {
          if (token !== this._loadToken) return
          this.renderOrder(sync.mapCloudOrder(data))
        }).catch((error) => {
          if (token !== this._loadToken) return
          if (!cached) this.setData({ exists: false })
          wx.showToast({ title: String((error && error.message) || '订单读取失败'), icon: 'none' })
        })
    }
    this.renderOrder(cached)
  },

  renderOrder(o) {
    if (!o) {
      this.setData({ exists: false })
      return
    }

    const isVoid = o.status === 'void'
    this.creditPhone = o.creditPhone || ''

    const items = (o.items || []).map((it, idx) => ({
      key: it.goodsId + '_' + idx,
      name: it.name,
      unit: it.unit,
      qty: it.qty,
      qtyText: String(it.qty),
      priceText: money.format(it.price),
      priceOverrideLabel:
        it.basePrice !== undefined && it.basePrice !== it.price
          ? '原价 ¥' + money.format(it.basePrice) + ' → 改价'
          : '',
      amountText: money.format(it.linePaid),
      discountLabel:
        it.discountType && it.discountType !== 'none'
          ? it.discountType === 'percent'
            ? money.toInput(it.discountValue / 10) + '折'
            : it.discountType === 'fixed_price'
            ? '一口价'
            : '立减'
          : ''
    }))

    const rate =
      o.profit === null || !o.receivable ? null : Math.round((o.profit / o.receivable) * 1000) / 10

    this.setData({
      exists: true,
      order: {
        no: o.no,
        timeText: dateText(o.createdAt),
        payName: PAY_NAME[o.payMethod] || '其他',
        isVoid,
        statusText: isVoid ? '已撤单' : '已完成',
        itemCount: o.itemCount,
        items,
        originalText: money.format(o.originalAmount),
        itemDiscountText: money.format(o.itemDiscount),
        hasItemDiscount: o.itemDiscount > 0,
        orderDiscountText: money.format(o.orderDiscount),
        hasOrderDiscount: o.orderDiscount > 0,
        roundOffText: money.format(Math.abs(o.roundOff)),
        roundOffSign: o.roundOff > 0 ? '-' : '+',
        hasRoundOff: o.roundOff !== 0,
        receivableText: money.format(o.receivable),
        paidText: money.format(o.paidAmount),
        changeText:
          o.changeAmount === null || o.changeAmount === undefined
            ? ''
            : money.format(o.changeAmount),
        costText: o.costTotal === null ? '—' : money.format(o.costTotal),
        profitText: o.profit === null ? '—' : money.format(o.profit),
        rateText: rate === null ? '—' : rate + '%',
        hasCost: o.costTotal !== null,
        isCredit: o.payMethod === 'credit',
        creditName: o.creditName || '',
        creditPhone: maskPhone(o.creditPhone),
        voidReason: o.voidReason || '',
        operatorName: o.operatorName || '',
        settled: o.payMethod === 'credit' ? !!o.settled : true
      }
    })
  },

  callPhone() {
    const phone = this.creditPhone
    if (!phone) return
    wx.makePhoneCall({ phoneNumber: phone })
  },

  onSettle() {
    const self = this
    const nowSettled = this.data.order.settled

    if (store.getMode() === 'team') {
      wx.showLoading({ title: '提交中' })
      cloud
        .call('checkout', { action: 'settle', orderId: this.id, settled: !nowSettled })
        .then((data) => {
          store.patchOrder(self.id, {
            settled: !!data.settled,
            settledAt: data.settledAt || null
          })
          store.flush()
          wx.hideLoading()
          self.reload()
          wx.showToast({ title: nowSettled ? '已撤销结清' : '已标记结清', icon: 'none' })
        })
        .catch((e) => {
          wx.hideLoading()
          wx.showModal({
            title: '操作失败',
            content: String((e && e.message) || e),
            showCancel: false
          })
        })
      return
    }

    const ok = store.settleOrder(this.id)
    if (!ok) {
      wx.showToast({ title: '操作失败', icon: 'none' })
      return
    }
    store.flush()
    this.reload()
    wx.showToast({ title: nowSettled ? '已撤销结清' : '已标记结清', icon: 'none' })
  },

  onVoid() {
    const self = this

    wx.showModal({
      title: '撤销这笔订单',
      content: '撤单后库存会加回去，这笔不计入营收。请填写撤单原因。',
      editable: true,
      placeholderText: '例如：顾客取消、收款录错',
      confirmColor: '#E5484D',
      success(res) {
        if (!res.confirm) return
        const reason = String(res.content || '').trim()
        if (!reason) {
          wx.showToast({ title: '请填写撤单原因', icon: 'none' })
          return
        }

        if (store.getMode() === 'team') {
          wx.showLoading({ title: '撤单中' })
          cloud
            .call('checkout', { action: 'void', orderId: self.id, reason })
            .then((data) => {
              store.patchOrder(self.id, {
                status: 'void',
                voidedAt: data.voidedAt || Date.now(),
                voidReason: data.voidReason || reason,
                updatedAt: data.updatedAt || Date.now()
              })
              store.flush()
              if (sync.ready()) sync.pullOnce()
              wx.hideLoading()
              wx.showToast({ title: '已撤单', icon: 'none' })
              self.reload()
            })
            .catch((e) => {
              wx.hideLoading()
              wx.showModal({
                title: '撤单失败',
                content: String((e && e.message) || e),
                showCancel: false
              })
            })
          return
        }

        const ok = store.voidOrder(self.id, reason)
        if (ok) {
          store.flush()
          wx.showToast({ title: '已撤单', icon: 'none' })
          self.reload()
        } else {
          wx.showToast({ title: '撤单失败', icon: 'none' })
        }
      }
    })
  }
})
