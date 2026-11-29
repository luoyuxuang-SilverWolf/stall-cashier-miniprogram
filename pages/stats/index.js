const store = require('../../core/store')
const money = require('../../core/money')

const PAY_NAME = {
  wechat: '微信',
  alipay: '支付宝',
  cash: '现金',
  credit: '赊账',
  gift: '赠送',
  other: '其他'
}

const PERIODS = [
  { key: 'today', name: '今天' },
  { key: 'week', name: '近 7 天' },
  { key: 'month', name: '近 30 天' }
]

const DAY = 86400000

Page({
  data: {
    periods: PERIODS,
    period: 'today',
    sumText: '0.00',
    countText: '0',
    avgText: '0.00',
    profitText: '0.00',
    missingCost: false,
    bars: [],
    barMaxText: '0.00',
    pays: [],
    tops: [],
    empty: true
  },

  onShow() {
    this.reload()
  },

  onPeriod(e) {
    this.setData({ period: e.currentTarget.dataset.key }, () => this.reload())
  },

  reload() {
    const now = Date.now()
    const today = store.startOfDay(now)
    const period = this.data.period

    let from = today
    if (period === 'week') from = today - 6 * DAY
    if (period === 'month') from = today - 29 * DAY

    const orders = store.ordersBetween(from, now + 1)
    const sum = store.summarize(orders)

    /* 近 7 天趋势 */
    const bars = []
    let max = 0
    for (let i = 6; i >= 0; i--) {
      const start = today - i * DAY
      const end = start + DAY
      const dayOrders = store.ordersBetween(start, end)
      const daySum = store.summarize(dayOrders)
      const d = new Date(start)
      bars.push({
        label: d.getMonth() + 1 + '/' + d.getDate(),
        value: daySum.receivable,
        h: 0,
        valueText: money.format(daySum.receivable)
      })
      if (daySum.receivable > max) max = daySum.receivable
    }
    const scale = max > 0 ? max : 1
    bars.forEach((b) => {
      b.h = Math.max(3, Math.round((b.value / scale) * 100))
    })

    /* 支付方式占比 */
    const keys = Object.keys(sum.payMap)
    let payTotal = 0
    keys.forEach((k) => {
      payTotal += sum.payMap[k]
    })
    if (!payTotal) payTotal = 1

    const pays = keys
      .map((k) => ({
        key: k,
        name: PAY_NAME[k] || '其他',
        amount: sum.payMap[k],
        amountText: money.format(sum.payMap[k]),
        pct: Math.round((sum.payMap[k] / payTotal) * 100),
        w: ''
      }))
      .sort((a, b) => b.amount - a.amount)

    pays.forEach((p) => {
      p.w = Math.max(2, p.pct)
    })

    /* 商品排行 */
    const rank = store.goodsRank(orders, 5)
    let maxQty = 1
    rank.forEach((r) => {
      if (r.qty > maxQty) maxQty = r.qty
    })

    const tops = rank.map((r) => ({
      name: r.name,
      qtyText: String(r.qty),
      amountText: money.format(r.amount),
      w: Math.max(6, Math.round((r.qty / maxQty) * 100))
    }))

    this.setData({
      sumText: money.format(sum.receivable),
      countText: String(sum.count),
      avgText: money.format(sum.avg),
      profitText: sum.missingCost ? '—' : money.format(sum.profit),
      missingCost: sum.missingCost,
      bars,
      barMaxText: money.format(max),
      pays,
      tops,
      empty: orders.length === 0
    })
  }
})
