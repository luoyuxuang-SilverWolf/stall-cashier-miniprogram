const store = require('../../core/store')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const reportAnalytics = require('../../core/report-analytics')
const access = require('../../core/access')

const PAY_NAME = {
  wechat: '微信',
  alipay: '支付宝',
  cash: '现金',
  credit: '赊账',
  gift: '赠送'
}

Page({
  data: {
    amountText: '0.00',
    changeText: '',
    payName: '',
    countText: '',
    profitText: '',
    hasProfit: false,
    isCredit: false,
    creditName: '',
    heroTitle: '收款成功',
    countdown: 5,
    orderId: ''
  },

  onLoad(options) {
    const order = store.findOrder(options.id)
    if (!order) {
      wx.showToast({ title: '订单不存在', icon: 'none' })
      setTimeout(() => wx.switchTab({ url: '/pages/cashier/index' }), 600)
      return
    }

    const hasChange =
      order.payMethod === 'cash' &&
      order.changeAmount !== null &&
      order.changeAmount !== undefined &&
      order.changeAmount >= 0

    this.setData({
      orderId: order.id,
      amountText: money.format(order.receivable),
      changeText: hasChange ? money.format(order.changeAmount) : '',
      payName: PAY_NAME[order.payMethod] || '其他',
      countText: order.itemCount + ' 件 · ' + order.no,
      profitText: (access.can('viewCost') || access.can('manageCost')) && order.profit !== null
        ? money.format(order.profit) : '',
      hasProfit: (access.can('viewCost') || access.can('manageCost')) && order.profit !== null,
      isCredit: order.payMethod === 'credit',
      creditName: order.creditName || '',
      heroTitle: order.payMethod === 'credit' ? '已记入赊账' : '收款成功'
    })

    this.startCountdown()
    // 成交后预热当日云端日报；账本打开时会继续完成尚未处理的分页。
    if (store.getMode() === 'team' && cloud.enabled()) {
      cloud.call('report', { action: 'dailyBackfill',
        day: reportAnalytics.dayKey(order.createdAt || Date.now()) }).catch(() => null)
    }
  },

  startCountdown() {
    const self = this
    this.timer = setInterval(function () {
      const n = self.data.countdown - 1
      if (n <= 0) {
        self.stopCountdown()
        self.goCashier()
        return
      }
      self.setData({ countdown: n })
    }, 1000)
  },

  stopCountdown() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  },

  onUnload() {
    this.stopCountdown()
  },

  goCashier() {
    this.stopCountdown()
    wx.switchTab({ url: '/pages/cashier/index' })
  },

  goDetail() {
    this.stopCountdown()
    wx.redirectTo({ url: '/pages/orders/detail?id=' + this.data.orderId })
  }
})
