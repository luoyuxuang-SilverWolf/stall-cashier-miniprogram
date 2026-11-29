const store = require('../../core/store')
const money = require('../../core/money')
const sync = require('../../core/sync')
const cloud = require('../../core/cloud')
const auth = require('../../core/auth')
const cashierStats = require('../../core/cashier-stats')
const reportAnalytics = require('../../core/report-analytics')
const access = require('../../core/access')

const PAY_NAME = {
  wechat: '微信',
  alipay: '支付宝',
  cash: '现金',
  credit: '赊账',
  gift: '赠送',
  other: '其他'
}

const RANGES = [
  { key: 'today', name: '今天' },
  { key: 'yesterday', name: '昨天' },
  { key: 'week', name: '近 7 天' },
  { key: 'all', name: '全部' }
]

const PERIODS = [
  { key: 'today', name: '今天' },
  { key: 'week', name: '近 7 天' },
  { key: 'month', name: '近 30 天' },
  { key: 'custom', name: '自定义' }
]

const CASHIER_SORTS = [
  { key: 'turnover', name: '成交额' },
  { key: 'received', name: '实收额' },
  { key: 'orderCount', name: '订单数' },
  { key: 'profit', name: '毛利' }
]

const DAY = 86400000

function pad2(n) {
  return n < 10 ? '0' + n : '' + n
}

function timeText(ts) {
  const d = new Date(ts)
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
}

Page({
  data: {
    tab: 'stats',

    today: {
      sumText: '0.00',
      countText: '0',
      avgText: '0.00',
      profitText: '0.00',
      missingCost: false
    },
    todayState: 'loading',

    ranges: RANGES,
    range: 'today',
    groups: [],
    empty: true,
    historyLoading: false,
    historyHasMore: false,
    historyError: '',
    unsettledOnly: false,
    unsettledText: '0.00',
    unsettledCount: 0,
    unsettledState: 'ready',

    periods: PERIODS,
    period: 'today',
    customFrom: reportAnalytics.dayKey(Date.now()),
    customTo: reportAnalytics.dayKey(Date.now()),
    analyticsState: 'loading',
    analyticsMessage: '',
    analyticsMissing: [],
    analyticsBackfillBusy: false,
    analyticsBackfillText: '',
    exportBusy: false,
    exportText: '',
    exportFileReady: false,
    inventoryState: 'loading',
    inventoryView: null,
    analyticsScope: 'store',
    analyticsView: null,
    analyticsCompare: { previous: '—', year: '—', previousRange: '', yearRange: '' },
    analyticsSort: 'amount',
    categoryShare: 'amount',
    analyticsExpanded: false,
    trendMetric: 'turnover',
    trendSource: '',
    cashierSorts: CASHIER_SORTS,
    cashierSort: 'turnover',
    cashierRows: [],
    cashierListExpanded: false,
    cashierHasMore: false,
    cashierHiddenCount: 0,
    cashierLoading: false,
    cashierEmpty: true,
    cashierSourceText: '',
    cashierSourceWarning: false,
    cashierExpandedId: '',
    breakdownState: 'ready',
    showStoreTurnover: false,
    isOwnerStorePrimary: false,
    storeTodayTurnover: {
      state: 'hidden',
      amountText: '',
      countText: '0',
      avgText: '0.00',
      profitText: '0.00',
      missingCost: false
    },
    storePeriodTurnover: {
      state: 'hidden',
      amountText: '',
      countText: '0',
      avgText: '0.00',
      profitText: '0.00',
      missingCost: false
    },
    stat: {
      sumText: '0.00',
      countText: '0',
      avgText: '0.00',
      profitText: '0.00',
      missingCost: false,
      bars: [],
      barMaxText: '0.00',
      pays: [],
      tops: []
    }
  },

  onShow() {
    this.setData({ cashierListExpanded: false, cashierExpandedId: '' }, () => this.reload())
  },

  onPullDownRefresh() {
    const finish = () => {
      wx.stopPullDownRefresh()
    }
    const reload = () => Promise.resolve(this.reload()).then(finish, finish)
    const task = sync.ready() ? sync.pullOnce() : null
    Promise.resolve(task).then(reload, reload)
  },

  onTab(e) {
    const tab = e.currentTarget.dataset.tab
    this.setData({ tab }, () => {
      if (tab === 'orders') this.loadOrders()
    })
  },

  onReachBottom() {
    if (this.data.tab === 'orders' && this.isTeamMember() && this.data.historyHasMore) {
      this.loadCloudOrders(this._historyFrom, this._historyTo, false)
    }
  },

  loadMoreHistory() {
    if (this.data.historyHasMore) this.loadCloudOrders(this._historyFrom, this._historyTo, false)
  },

  retryHistory() {
    if (!this.isTeamMember()) return
    this.loadCloudOrders(this._historyFrom, this._historyTo, !this._historyCursor)
  },

  onRange(e) {
    this.setData({ range: e.currentTarget.dataset.key }, () => this.loadOrders())
  },

  onPeriod(e) {
    this.setData({
      period: e.currentTarget.dataset.key,
      cashierListExpanded: false,
      cashierExpandedId: ''
    }, () => this.loadStats())
  },

  onCustomFrom(e) { this.setData({ customFrom: e.detail.value }) },
  onCustomTo(e) { this.setData({ customTo: e.detail.value }) },
  onApplyCustom() {
    const from = reportAnalytics.dayStart(this.data.customFrom)
    const to = reportAnalytics.dayStart(this.data.customTo) + DAY
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to ||
        to - from > 366 * DAY || to > reportAnalytics.dayStart(reportAnalytics.dayKey(Date.now())) + DAY) {
      wx.showToast({ title: '请选择最多 366 天的有效日期', icon: 'none' })
      return
    }
    this.setData({ period: 'custom', cashierListExpanded: false }, () => this.loadStats())
  },
  onAnalyticsScope(e) {
    this.setData({ analyticsScope: e.currentTarget.dataset.scope }, () => this.renderAnalytics())
  },
  onAnalyticsSort(e) {
    this.setData({ analyticsSort: e.currentTarget.dataset.sort, analyticsExpanded: false },
      () => this.renderAnalytics())
  },
  onCategoryShare(e) {
    this.setData({ categoryShare: e.currentTarget.dataset.field }, () => this.renderAnalytics())
  },
  onAnalyticsExpand() {
    this.setData({ analyticsExpanded: !this.data.analyticsExpanded }, () => this.renderAnalytics())
  },
  onTrendMetric(e) {
    this.setData({ trendMetric: e.currentTarget.dataset.metric }, () => this.renderAnalytics())
  },
  onTrendPoint(e) {
    wx.showModal({ title: e.currentTarget.dataset.label || '趋势',
      content: e.currentTarget.dataset.value || '', showCancel: false })
  },

  onCashierSort(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ cashierSort: key, cashierListExpanded: false, cashierExpandedId: '' }, () =>
      this.renderCashierStats()
    )
  },

  onCashierListToggle() {
    const expanded = !this.data.cashierListExpanded
    this.setData({
      cashierListExpanded: expanded,
      cashierExpandedId: expanded ? this.data.cashierExpandedId : ''
    }, () => this.renderCashierStats())
  },

  onCashierRow(e) {
    const id = e.currentTarget.dataset.id
    this.setData({ cashierExpandedId: this.data.cashierExpandedId === id ? '' : id }, () =>
      this.renderCashierStats()
    )
  },

  reload() {
    this._autoBackfillKey = ''
    return Promise.all([this.loadToday(), this.loadOrders(), this.loadStats()])
  },

  isTeamMember() {
    const role = auth.getProfile().role
    return store.getMode() === 'team' && (role === 'owner' || role === 'staff')
  },

  personalOrdersBetween(from, to) {
    const orders = store.ordersBetween(from, to)
    if (store.getMode() !== 'team' || auth.getProfile().role !== 'owner') return orders
    const myName = String(auth.getProfile().name || '').trim()
    // 店长本机缓存包含全店订单；离线时用唯一称呼快照筛出本人订单。
    // 联网后会再由云端 isMe 汇总覆盖金额、单数、客单价和毛利。
    return orders.filter((order) => String(order.operatorName || '').trim() === myName)
  },

  /* ---------------------------- 今日概览 ---------------------------- */

  loadToday() {
    const now = Date.now()
    const start = reportAnalytics.dayStart(reportAnalytics.dayKey(now))
    const sum = store.summarize(this.personalOrdersBetween(start, now + 1))
    const team = this.isTeamMember()
    const unsettledOrders = team ? [] : this.personalOrdersBetween(0, now + 1).filter(
      (order) => order.payMethod === 'credit' && order.status === 'paid' && !order.settled
    )
    const unsettled = team ? null : reportAnalytics.localCreditSummary()

    this.setData({
      today: {
        sumText: money.format(sum.receivable),
        countText: String(sum.count),
        avgText: money.format(sum.avg),
        profitText: sum.missingCost ? '—' : money.format(sum.profit),
        missingCost: sum.missingCost
      },
      unsettledText: team || !unsettled.complete ? '' : money.format(unsettled.amount),
      unsettledCount: team || !unsettled.complete ? 0 : unsettled.count,
      unsettledState: team ? 'loading' : (unsettled.complete ? 'ready' : 'error'),
      unsettledDetailsIncomplete: !team && unsettled.complete && unsettled.count > unsettledOrders.length
    })
    if (!team) {
      const daily = reportAnalytics.localRange(start, start + DAY)
      if (daily.complete) this.setData({ todayState: 'ready', today: {
        sumText: money.format(daily.my.turnover), countText: String(daily.my.orderCount),
        avgText: money.format(daily.my.orderCount ? Math.round(daily.my.turnover / daily.my.orderCount) : 0),
        profitText: daily.my.profit === null ? '—' : money.format(daily.my.profit),
        missingCost: !!daily.my.missingCost } })
      else this.setData({ todayState: 'error' })
      return Promise.resolve()
    }
    const todayToken = (this._todayAnalyticsToken || 0) + 1
    this._todayAnalyticsToken = todayToken
    this.setData({ todayState: 'loading', storeTodayTurnover: { state: 'loading' } })
    const dailyTask = this.withTimeout(cloud.call('report', {
      action: 'analytics', from: start, to: start + DAY, compact: true }), 20000)
      .then((daily) => {
        if (todayToken !== this._todayAnalyticsToken) return
        if (!daily || !daily.complete) throw new Error('今日统计未补齐')
        const own = daily.my
        const today = { sumText: money.format(own.turnover),
          countText: String(own.orderCount),
          avgText: money.format(own.orderCount ? Math.round(own.turnover / own.orderCount) : 0),
          profitText: own.profit === null ? '—' : money.format(own.profit),
          missingCost: !!own.missingCost }
        this.setData({ todayState: 'ready', today })
        this.applyStoreTurnover(daily.store, true, true)
      }).catch(() => {
        if (todayToken !== this._todayAnalyticsToken) return
        this.setData({ todayState: 'error', storeTodayTurnover: { state: 'error' } })
      })
    const token = (this._creditSummaryToken || 0) + 1
    this._creditSummaryToken = token
    const creditTask = cloud.call('report', { action: 'creditOutstanding',
      scope: auth.getProfile().role === 'owner' ? 'store' : 'mine' }).then((result) => {
      if (token !== this._creditSummaryToken) return
      this.setData({
        unsettledText: money.format(result.amount || 0),
        unsettledCount: Math.max(0, Number(result.count) || 0),
        unsettledState: 'ready'
      })
    }).catch((error) => {
      if (token !== this._creditSummaryToken) return
      this.setData({ unsettledState: 'error', unsettledCount: 0, unsettledText: '' })
      if (sync.handleMembershipError(error)) return
      sync.handleNameConflict(error)
    })
    return Promise.all([dailyTask, creditTask])
  },

  showUnsettled() {
    if (this.data.unsettledState !== 'ready' || this.data.unsettledCount <= 0) return
    this.setData({ tab: 'orders', unsettledOnly: true }, () => this.loadOrders())
  },

  clearUnsettled() {
    this.setData({ unsettledOnly: false }, () => this.loadOrders())
  },

  /* ---------------------------- 明细 ---------------------------- */

  loadOrders() {
    const now = Date.now()
    const today = store.startOfDay(now)
    const range = this.data.range

    let from = 0
    let to = now + 1

    if (range === 'today') {
      from = today
    } else if (range === 'yesterday') {
      from = today - DAY
      to = today
    } else if (range === 'week') {
      from = today - 6 * DAY
    }

    if (this.isTeamMember()) {
      if (this.data.tab !== 'orders') return Promise.resolve()
      return this.loadCloudOrders(this.data.unsettledOnly ? 0 : from, to, true)
    }
    const orders = this.data.unsettledOnly
      ? this.personalOrdersBetween(0, now + 1).filter(
          (o) => o.payMethod === 'credit' && o.status === 'paid' && !o.settled
        )
      : store.ordersBetween(from, to)
    this.renderOrderGroups(orders)
  },

  loadCloudOrders(from, to, reset) {
    if (reset) {
      this._historyToken = (this._historyToken || 0) + 1
      this._historyOrders = []
      this._historyCursor = null
      this._historyFrom = from
      this._historyTo = to
      this._historyBusy = false
      this.setData({ groups: [], empty: false, historyHasMore: false, historyError: '' })
    }
    if (this._historyBusy) return Promise.resolve()
    const token = this._historyToken
    this._historyBusy = true
    this.setData({ historyLoading: true, historyError: '' })
    return cloud.call('sync', {
      action: 'orderHistory', from, to, cursor: this._historyCursor
    }).then((data) => {
      if (token !== this._historyToken) return
      this._historyCursor = data.cursor || null
      this._historyOrders = this._historyOrders.concat((data.orders || []).map(sync.mapCloudOrder))
      const visible = this.data.unsettledOnly
        ? this._historyOrders.filter((o) => o.payMethod === 'credit' && o.status === 'paid' && !o.settled)
        : this._historyOrders
      this.renderOrderGroups(visible)
      this.setData({ historyHasMore: !!data.hasMore })
    }).catch((error) => {
      if (token !== this._historyToken) return
      this.setData({ historyError: '云端明细暂不可用，请稍后重试' })
      if (sync.handleMembershipError(error)) return
      sync.handleNameConflict(error)
    }).finally(() => {
      if (token !== this._historyToken) return
      this._historyBusy = false
      this.setData({ historyLoading: false })
    })
  },

  renderOrderGroups(orders) {
    const now = Date.now()
    const todayKey = store.dayKey(now)
    const yestKey = store.dayKey(now - DAY)

    const map = {}
    const groups = []

    orders.forEach((o) => {
      const k = store.dayKey(o.createdAt)
      let g = map[k]
      if (!g) {
        let label = k
        if (k === todayKey) label = '今天'
        else if (k === yestKey) label = '昨天'
        else {
          const d = new Date(o.createdAt)
          label = d.getMonth() + 1 + '月' + d.getDate() + '日'
        }
        g = { date: k, label, items: [], total: 0, count: 0, totalText: '0.00' }
        map[k] = g
        groups.push(g)
      }

      const isVoid = o.status === 'void'
      const isCredit = o.payMethod === 'credit'

      g.items.push({
        id: o.id,
        time: timeText(o.createdAt),
        count: o.itemCount,
        amountText: money.format(o.receivable),
        payName: PAY_NAME[o.payMethod] || '其他',
        isVoid,
        isCredit,
        creditName: o.creditName || '',
        unsettled: isCredit && o.status === 'paid' && !o.settled,
        settled: isCredit && !!o.settled
      })

      if (!isVoid) {
        g.total += o.receivable
        g.count += 1
      }
    })

    groups.forEach((g) => {
      g.totalText = money.format(g.total)
    })

    this.setData({ groups, empty: orders.length === 0 })
  },

  /* ---------------------------- 统计 ---------------------------- */

  loadStats() {
    const now = Date.now()
    const today = reportAnalytics.dayStart(reportAnalytics.dayKey(now))
    const period = this.data.period

    let from = today
    if (period === 'week') from = today - 6 * DAY
    if (period === 'month') from = today - 29 * DAY
    let to = today + DAY
    if (period === 'custom') {
      from = reportAnalytics.dayStart(this.data.customFrom)
      to = reportAnalytics.dayStart(this.data.customTo) + DAY
    }

    const orders = this.personalOrdersBetween(from, Math.min(to, now + 1))
    const sum = store.summarize(orders)
    const showStoreTurnover = this.isTeamMember()
    const isOwnerStorePrimary =
      store.getMode() === 'team' && auth.getProfile().role === 'owner'
    // 每次重载都先让旧的“今日全店流水”请求失效，避免快速切换周期时
    // 较早失败的请求覆盖较新的成功结果。
    this._storeTodayRequestToken = (this._storeTodayRequestToken || 0) + 1

    this.setData({
      showStoreTurnover,
      isOwnerStorePrimary,
      breakdownState: showStoreTurnover ? 'loading' : 'ready',
      storePeriodTurnover: showStoreTurnover
        ? { state: 'loading', amountText: '' }
        : { state: 'hidden', amountText: '' },
      storeTodayTurnover: this.data.storeTodayTurnover
    })

    /* 近 7 天趋势 */
    const bars = []
    let max = 0
    for (let i = 6; i >= 0; i--) {
      const start = today - i * DAY
      const end = start + DAY
      const daySum = store.summarize(store.ordersBetween(start, end))
      const d = new Date(start)
      bars.push({
        label: d.getMonth() + 1 + '/' + d.getDate(),
        value: daySum.receivable,
        h: 0
      })
      if (daySum.receivable > max) max = daySum.receivable
    }
    const scale = max > 0 ? max : 1
    bars.forEach((b) => {
      b.h = Math.max(3, Math.round((b.value / scale) * 100))
    })

    /* 收款方式 */
    const keys = Object.keys(
      Object.assign({}, sum.payMap || {}, sum.payCountMap || {})
    )
    const payCountTotal = Math.max(1, Number(sum.count) || 0)

    const pays = keys
      .map((k) => {
        const amount = Math.max(0, Number(sum.payMap[k]) || 0)
        const count = Math.max(0, Number(sum.payCountMap[k]) || 0)
        return {
          key: k,
          name: PAY_NAME[k] || '其他',
          amount,
          amountText: money.format(amount),
          count,
          pct: Math.round((count / payCountTotal) * 100),
          w: 0
        }
      })
      .sort((a, b) => b.count - a.count || b.amount - a.amount)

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
      stat: {
        sumText: money.format(sum.receivable),
        countText: String(sum.count),
        avgText: money.format(sum.avg),
        profitText: sum.missingCost ? '—' : money.format(sum.profit),
        missingCost: sum.missingCost,
        bars,
        barMaxText: money.format(max),
        pays: showStoreTurnover ? [] : pays,
        tops: showStoreTurnover ? [] : tops
      }
    })

    this._cashierRequestToken = (this._cashierRequestToken || 0) + 1
    this._breakdownRequestToken = (this._breakdownRequestToken || 0) + 1
    this.setData({ cashierRows: [], cashierLoading: true,
      cashierSourceText: '正在核对完整统计…', breakdownState: 'loading' })
    const analyticsTask = this.loadAnalytics(from, to)
    const inventoryTask = this.loadInventoryOverview()
    return Promise.all([analyticsTask, inventoryTask])
  },

  loadSalesBreakdown(from, to, scope) {
    const token = (this._breakdownRequestToken || 0) + 1
    this._breakdownRequestToken = token
    if (!cloud.enabled() || !cloud.getShopId()) {
      this.setData({ breakdownState: 'error' })
      return Promise.resolve()
    }
    return this.withTimeout(
      cloud.call('report', { action: 'salesBreakdown', from, to }),
      10000
    )
      .then((data) => {
        if (token !== this._breakdownRequestToken) return
        if (
          !data || data.complete !== true || data.scope !== scope ||
          Number(data.from) !== from || Number(data.to) !== to ||
          !Array.isArray(data.pays) || !Array.isArray(data.tops)
        ) throw new Error('云端销售分类统计不完整')

        const countTotal = Math.max(1, data.pays.reduce(
          (total, row) => total + Math.max(0, Math.round(Number(row.count) || 0)),
          0
        ))
        const pays = data.pays.map((row) => {
          const amount = Math.max(0, Math.round(Number(row.amount) || 0))
          const count = Math.max(0, Math.round(Number(row.count) || 0))
          const pct = Math.round((count / countTotal) * 100)
          return {
            key: row.key,
            name: PAY_NAME[row.key] || '其他',
            amount,
            amountText: money.format(amount),
            count,
            pct,
            w: Math.max(2, pct)
          }
        }).sort((a, b) => b.count - a.count || b.amount - a.amount)
        const maxQty = Math.max(1, ...data.tops.map((row) => Number(row.qty) || 0))
        const tops = data.tops.map((row) => ({
          name: String(row.name || ''),
          qtyText: String(row.qty),
          w: Math.max(6, Math.round(((Number(row.qty) || 0) / maxQty) * 100))
        }))
        this.setData({
          breakdownState: 'ready',
          stat: Object.assign({}, this.data.stat, { pays, tops })
        })
      })
      .catch(() => {
        if (token !== this._breakdownRequestToken) return
        this.setData({
          breakdownState: 'error',
          stat: Object.assign({}, this.data.stat, { pays: [], tops: [] })
        })
      })
  },

  loadAnalytics(from, to) {
    const token = (this._analyticsToken || 0) + 1
    this._analyticsToken = token
    this._analyticsRange = { from, to }
    this._analyticsData = null
    this._analyticsComparison = null
    this.setData({ analyticsState: 'loading', analyticsMessage: '', analyticsMissing: [],
      analyticsView: null })
    const task = this.isTeamMember()
      ? this.withTimeout(cloud.call('report', { action: 'analytics', from, to }), 20000)
      : Promise.resolve(reportAnalytics.localRange(from, to))
    return task.then((data) => {
      if (token !== this._analyticsToken) return
      if (!data || data.complete !== true) {
        this.setData({ analyticsState: 'incomplete',
          analyticsMessage: data && data.reason || '该日期范围尚未补齐云端统计',
          analyticsMissing: data && data.missingDays || [],
          breakdownState: 'error', cashierLoading: false,
          cashierSourceText: '完整统计暂不可用', cashierRows: [], cashierEmpty: false,
          cashierSourceWarning: true,
          storePeriodTurnover: { state: 'error', amountText: '' } })
        if (this.isTeamMember() && data && Array.isArray(data.missingDays) && data.missingDays.length) {
          const key = from + ':' + to + ':' + data.missingDays.join(',')
          if (this._autoBackfillKey !== key) {
            this._autoBackfillKey = key
            this.onAnalyticsBackfill()
          }
        }
        return
      }
      this._analyticsData = data
      this._autoBackfillKey = ''
      this.setData({ analyticsState: 'ready', analyticsMissing: [],
        analyticsMessage: data.receiptsComplete ? '' : '历史实收不可追溯；成交额及其他指标仍可查看' })
      this.renderAnalytics()
      this.renderInventory()
      this._cashierReceiptsComplete = data.receiptsComplete === true
      this._cashierRows = this.isTeamMember() ? data.cashiers || [] : [{
        id: 'single', name: auth.getProfile().name || '我', role: 'owner', isMe: true,
        turnover: data.my.turnover, received: data.my.receipts,
        orderCount: data.my.orderCount, itemCount: data.my.itemCount,
        avg: data.my.orderCount ? Math.round(data.my.turnover / data.my.orderCount) : 0,
        profit: data.my.profit, missingCost: data.my.missingCost,
        voidCount: data.my.voidCount, voidAmount: data.my.voidAmount
      }]
      this.setData({ cashierLoading: false, cashierSourceText: this.isTeamMember()
        ? '云端完整统计 · ' + this._cashierRows.length + ' 名收银员'
        : '单人版完整账簿', cashierSourceWarning: false })
      this.renderCashierStats()
      this.loadAnalyticsComparison(from, to, token)
    }).catch((error) => {
      if (token !== this._analyticsToken) return
      this.setData({ analyticsState: 'error', analyticsMessage: '统计暂不可用，请下拉重试',
        analyticsView: null, breakdownState: 'error', cashierLoading: false,
        cashierSourceText: '完整统计暂不可用', cashierRows: [], cashierEmpty: false,
        cashierSourceWarning: true,
        storePeriodTurnover: { state: 'error', amountText: '' } })
      if (this.isTeamMember()) {
        if (sync.handleMembershipError(error)) return
        sync.handleNameConflict(error)
      }
    })
  },

  loadAnalyticsComparison(from, to, token) {
    const duration = to - from
    const previous = { from: from - duration, to: from }
    const year = reportAnalytics.yearAgoRange(from, to)
    const fetch = (range) => {
      if (!range || range.from <= 0) return Promise.resolve(null)
      return (this.isTeamMember()
        ? this.withTimeout(cloud.call('report', { action: 'analytics',
          from: range.from, to: range.to, compact: true }), 20000)
        : Promise.resolve(reportAnalytics.localRange(range.from, range.to)))
        .catch(() => null)
    }
    Promise.all([fetch(previous), fetch(year)]).then(([prior, yearAgo]) => {
      if (token !== this._analyticsToken) return
      this._analyticsComparison = { previous: prior, year: yearAgo,
        previousRange: previous, yearRange: year }
      this.renderAnalytics()
    })
  },

  renderAnalytics() {
    const data = this._analyticsData
    if (!data || data.complete !== true) return
    const owner = this.isTeamMember() && auth.getProfile().role === 'owner'
    const scope = owner && this.data.analyticsScope === 'mine' ? 'mine' :
      owner ? 'store' : 'mine'
    const summary = scope === 'store' ? data.store : data.my
    const metric = this.data.trendMetric
    const dayParts = data.days || []
    const groupSize = dayParts.length <= 14 ? 1 : dayParts.length <= 90 ? 7 : 30
    const trend = []
    for (let start = 0; start < dayParts.length; start += groupSize) {
      const slice = dayParts.slice(start, start + groupSize)
      const value = slice.reduce((total, day) => {
        const row = scope === 'store' ? day.store : day.my
        if (metric === 'profit' && row.profit === null) return total
        return total + (Number(row[metric]) || 0)
      }, 0)
      const unknown = metric === 'profit' && slice.some((day) =>
        (scope === 'store' ? day.store : day.my).profit === null)
      trend.push({ key: slice[0].day, label: slice[0].day.slice(5), value, unknown,
        valueText: unknown ? '成本未知' : metric === 'orderCount' ? value + ' 单' : '¥' + money.format(value) })
    }
    const trendMax = Math.max(1, ...trend.filter((row) => !row.unknown).map((row) => Math.abs(row.value)))
    trend.forEach((row) => { row.h = row.unknown ? 0 : Math.max(3, Math.round(Math.abs(row.value) * 100 / trendMax)) })
    const sort = this.data.analyticsSort
    function sortRows(rows) {
      return (rows || []).slice().sort((a, b) => {
        const av = sort === 'profit' ? (a.missingCost ? -Infinity : a.amount - a.cost) : Number(a[sort]) || 0
        const bv = sort === 'profit' ? (b.missingCost ? -Infinity : b.amount - b.cost) : Number(b[sort]) || 0
        return bv - av || String(a.name || '').localeCompare(String(b.name || ''))
      })
    }
    const goodsAll = sortRows(summary.goods).map((row) => ({
      key: JSON.stringify([row.goodsId, row.name, row.categoryId, row.categoryName]),
      name: row.name, categoryName: row.categoryName, qty: row.qty,
      amountText: money.format(row.amount), discountText: money.format(row.discount),
      costText: row.missingCost ? '成本未知' : '¥' + money.format(row.cost),
      profitText: row.missingCost ? '—' : '¥' + money.format(row.amount - row.cost),
      marginText: row.missingCost || !row.amount ? '—' :
        Math.round((row.amount - row.cost) * 10000 / row.amount) / 100 + '%'
    }))
    const categoriesAll = sortRows(summary.categories).map((row) => ({
      key: JSON.stringify([row.categoryId, row.name]),
      name: row.name, qty: row.qty, amountText: money.format(row.amount),
      share: this.data.categoryShare === 'qty'
        ? (summary.itemCount ? Math.round(row.qty * 100 / summary.itemCount) : 0)
        : (summary.turnover ? Math.round(row.amount * 100 / summary.turnover) : 0),
      discountText: money.format(row.discount),
      costText: row.missingCost ? '成本未知' : '¥' + money.format(row.cost),
      profitText: row.missingCost ? '—' : '¥' + money.format(row.amount - row.cost),
      marginText: row.missingCost || !row.amount ? '—' :
        Math.round((row.amount - row.cost) * 10000 / row.amount) / 100 + '%'
    }))
    const countTotal = Math.max(1, summary.orderCount || 0)
    const pays = (summary.pays || []).map((row) => {
      const pct = Math.round((Number(row.count) || 0) * 100 / countTotal)
      return { key: row.key, name: PAY_NAME[row.key] || '其他',
        amountText: money.format(row.amount), count: row.count, pct, w: Math.max(2, pct) }
    }).sort((a, b) => b.count - a.count)
    const topQty = Math.max(1, ...goodsAll.map((row) => Number(row.qty) || 0))
    const tops = goodsAll.slice().sort((a, b) => b.qty - a.qty).slice(0, 5).map((row) => ({
      name: row.name, qtyText: String(row.qty), w: Math.max(6, Math.round(row.qty * 100 / topQty))
    }))
    const compare = this._analyticsComparison || {}
    const current = summary
    const reference = (item) => item && item.complete &&
      (scope === 'store' ? item.store : item.my)
    const previousChange = reportAnalytics.compare(current, reference(compare.previous), 'turnover')
    const yearChange = reportAnalytics.compare(current, reference(compare.year), 'turnover')
    const compareText = (change) => !change ? '—' :
      (change.delta >= 0 ? '+' : '') + '¥' + money.format(change.delta) +
      (change.percent === null ? '（基期为零）' : ' · ' + change.percent + '%')
    const view = {
      scope, scopeText: owner ? (scope === 'store' ? '全店' : '我的') : '我的',
      turnoverText: money.format(summary.turnover), orderCount: summary.orderCount,
      itemCount: summary.itemCount, avgText: money.format(summary.orderCount ?
        Math.round(summary.turnover / summary.orderCount) : 0),
      discountText: money.format(summary.discount),
      receiptsText: data.receiptsComplete ? '¥' + money.format(summary.receipts) : '—',
      profitText: summary.profit === null || summary.profit === undefined ? '—' :
        '¥' + money.format(summary.profit),
      marginText: summary.profit === null || !summary.turnover ? '—' :
        Math.round(summary.profit * 10000 / summary.turnover) / 100 + '%',
      missingCost: summary.missingCost || 0,
      voidText: summary.voidCount + ' 单 · ¥' + money.format(summary.voidAmount),
      generatedAtText: new Date(data.generatedAt || Date.now()).toLocaleString('zh-CN'),
      trend, trendUnit: groupSize === 1 ? '按日' : groupSize === 7 ? '按周' : '按约 30 天',
      trendMaxText: money.format(trendMax),
      goods: this.data.analyticsExpanded ? goodsAll : goodsAll.slice(0, 5),
      categories: this.data.analyticsExpanded ? categoriesAll : categoriesAll.slice(0, 5),
      hasMore: goodsAll.length > 5 || categoriesAll.length > 5,
      pays, tops,
      movements: (summary.movements || []).map((row) => ({
        type: row.type, qty: row.qty, amountText: money.format(row.amount), count: row.count }))
    }
    const todayPeriod = this.data.period === 'today'
    const patch = { analyticsView: view, analyticsCompare: {
      previous: compareText(previousChange), year: compareText(yearChange),
      previousRange: compare.previousRange ? reportAnalytics.dayKey(compare.previousRange.from) +
        ' 至 ' + reportAnalytics.dayKey(compare.previousRange.to - 1) : '',
      yearRange: compare.yearRange ? reportAnalytics.dayKey(compare.yearRange.from) +
        ' 至 ' + reportAnalytics.dayKey(compare.yearRange.to - 1) : '日期不可比' } }
    if (this.isTeamMember()) {
      patch.stat = Object.assign({}, this.data.stat, { pays, tops,
        bars: trend, barMaxText: money.format(trendMax),
        sumText: money.format(data.my.turnover),
        countText: String(data.my.orderCount),
        avgText: money.format(data.my.orderCount ? Math.round(data.my.turnover / data.my.orderCount) : 0),
        profitText: data.my.profit === null ? '—' : money.format(data.my.profit),
        missingCost: !!data.my.missingCost })
      patch.breakdownState = 'ready'
      if (todayPeriod) patch.today = {
        sumText: patch.stat.sumText, countText: patch.stat.countText,
        avgText: patch.stat.avgText, profitText: patch.stat.profitText,
        missingCost: patch.stat.missingCost }
      if (data.store) this.applyStoreTurnover(data.store, todayPeriod)
    } else {
      patch.stat = Object.assign({}, this.data.stat, { pays, tops,
        bars: trend, barMaxText: money.format(trendMax),
        sumText: money.format(data.my.turnover),
        countText: String(data.my.orderCount),
        avgText: money.format(data.my.orderCount ? Math.round(data.my.turnover / data.my.orderCount) : 0),
        profitText: data.my.profit === null ? '—' : money.format(data.my.profit),
        missingCost: !!data.my.missingCost })
      patch.breakdownState = 'ready'
      if (todayPeriod) patch.today = {
        sumText: patch.stat.sumText, countText: patch.stat.countText,
        avgText: patch.stat.avgText, profitText: patch.stat.profitText,
        missingCost: patch.stat.missingCost }
    }
    this.setData(patch)
  },

  loadInventoryOverview() {
    const token = (this._inventoryToken || 0) + 1
    this._inventoryToken = token
    this.setData({ inventoryState: 'loading', inventoryView: null })
    const task = this.isTeamMember()
      ? this.withTimeout(cloud.call('report', { action: 'inventoryOverview' }), 20000)
      : Promise.resolve(this.localInventoryOverview())
    return task.then((data) => {
      if (token !== this._inventoryToken) return
      if (!data || data.complete !== true) throw new Error('库存快照不完整')
      this._inventoryData = data
      this.setData({ inventoryState: 'ready' })
      this.renderInventory()
    }).catch(() => {
      if (token !== this._inventoryToken) return
      this.setData({ inventoryState: 'error', inventoryView: null })
    })
  },

  localInventoryOverview() {
    const goods = store.getState().goods || []
    const totals = { trackedSku: 0, untrackedSku: 0, onHand: 0, reserved: 0,
      available: 0, knownValue: 0, missingCostSku: 0, lowStockSku: 0, outOfStockSku: 0 }
    const items = []
    goods.forEach((product) => {
      if (product.deleted) return
      if (product.stockEnabled === false) { totals.untrackedSku++; return }
      totals.trackedSku++
      const onHand = Math.max(0, Math.round(Number(product.stock) || 0))
      const known = product.inventoryCostKnown === true
      totals.onHand += onHand; totals.available += onHand
      if (onHand > 0 && !known) totals.missingCostSku++
      else if (known) totals.knownValue += Math.max(0, Math.round(Number(product.stockValue) || 0))
      if (onHand === 0) totals.outOfStockSku++
      else if (Number(product.lowStock) > 0 && onHand <= Number(product.lowStock)) totals.lowStockSku++
      items.push({ id: product.id, name: product.name, onHand,
        available: onHand, known, value: known ? product.stockValue : null })
    })
    return { complete: true, totals, items, itemsComplete: true, generatedAt: Date.now() }
  },

  renderInventory() {
    const stock = this._inventoryData
    if (!stock || this.data.inventoryState !== 'ready') return
    const totals = stock.totals || {}
    const analytics = this._analyticsData
    const canViewCost = access.can('viewCost') || access.can('manageCost')
    const canViewMovements = access.can('viewMovements')
    const owner = !this.isTeamMember() || auth.getProfile().role === 'owner'
    const sales = analytics && analytics.complete && (owner ? analytics.store : analytics.my)
    const sold = Object.create(null)
    ;(sales && sales.goods || []).forEach((row) => {
      if (row.goodsId && Number(row.qty) > 0) sold[row.goodsId] =
        (sold[row.goodsId] || 0) + Number(row.qty)
    })
    const range = this._analyticsRange || { from: Date.now(), to: Date.now() + DAY }
    const days = Math.max(1, Math.round((range.to - range.from) / DAY))
    const unsold = stock.itemsComplete && sales ? (stock.items || [])
      .filter((item) => item.onHand > 0 && !sold[item.id]) : []
    const active = stock.itemsComplete && sales ? (stock.items || [])
      .filter((item) => item.available > 0 && sold[item.id] > 0)
      .map((item) => ({ name: item.name, days: Math.ceil(item.available * days / sold[item.id]) }))
      .sort((a, b) => a.days - b.days).slice(0, 5) : []
    const categoryMovements = Object.create(null)
    if (canViewMovements && analytics && analytics.inventoryComplete && sales) {
      ;(sales.movements || []).forEach((row) => {
        const categoryId = String(row.categoryId || 'history_unknown')
        const categoryName = String(row.categoryName || '历史分类未知')
        const type = String(row.type || 'other')
        const key = JSON.stringify([type, categoryId, categoryName])
        if (!categoryMovements[key]) categoryMovements[key] = {
          key, type, categoryName, qty: 0, amount: 0, count: 0
        }
        categoryMovements[key].qty += Number(row.qty) || 0
        if (row.amount === null || row.amount === undefined) categoryMovements[key].amount = null
        else if (categoryMovements[key].amount !== null) categoryMovements[key].amount += Number(row.amount) || 0
        categoryMovements[key].count += Number(row.count) || 0
      })
    }
    const movementGroup = (type) => type === 'sale' ? '销售出库' :
      type === 'restock' ? '入库' : type === 'void' ? '撤单回补' : '库存调整'
    this.setData({ inventoryView: {
      trackedSku: totals.trackedSku || 0, untrackedSku: totals.untrackedSku || 0,
      onHand: totals.onHand || 0, reserved: totals.reserved || 0,
      available: totals.available || 0,
      valueText: canViewCost && totals.knownValue !== null && totals.knownValue !== undefined
        ? '¥' + money.format(totals.knownValue) : '—',
      missingCostSku: canViewCost && totals.missingCostSku !== null && totals.missingCostSku !== undefined
        ? totals.missingCostSku : '—', lowStockSku: totals.lowStockSku || 0,
      outOfStockSku: totals.outOfStockSku || 0,
      updatedAtText: new Date(stock.generatedAt || Date.now()).toLocaleString('zh-CN'),
      unsoldState: !sales || !stock.itemsComplete ? 'incomplete' : 'ready',
      unsoldCount: unsold.length, unsold: unsold.slice(0, 5), active,
      movementState: !canViewMovements ? 'restricted' :
        analytics && analytics.inventoryComplete ? 'ready' : 'incomplete',
      movementCategories: Object.values(categoryMovements).map((row) => ({
        key: row.key, name: row.categoryName, group: movementGroup(row.type),
        qty: row.qty, count: row.count,
        amountText: canViewCost && row.amount !== null ? '¥' + money.format(row.amount) : '—'
      })),
      movements: canViewMovements && analytics && analytics.inventoryComplete && sales ?
        (sales.movements || []).map((row) => ({
          type: row.type, name: row.name || '', qty: row.qty,
          count: row.count,
          amountText: canViewCost && row.amount !== null && row.amount !== undefined
            ? '¥' + money.format(row.amount) : '—',
          key: JSON.stringify([row.type, row.goodsId || '', row.name || '']),
          group: movementGroup(row.type) })) : []
    } })
  },

  onInventoryLogs() {
    if (!access.guard('viewMovements', '店长未开放库存流水权限')) return
    wx.navigateTo({ url: '/pages/warehouse/logs' })
  },

  async onAnalyticsBackfill() {
    if (this.data.analyticsBackfillBusy || !this.isTeamMember()) return
    const missing = this.data.analyticsMissing.slice()
    if (!missing.length) return
    this.setData({ analyticsBackfillBusy: true, analyticsBackfillText: '正在自动补齐统计…',
      analyticsMessage: '正在自动补齐云端统计，请稍候' })
    try {
      for (let index = 0; index < missing.length; index++) {
        const day = missing[index]
        let done = false
        for (let attempt = 0; attempt < 30 && !done; attempt++) {
          this.setData({ analyticsBackfillText: '正在补齐 ' + day + '（' +
            (index + 1) + '/' + missing.length + '）' })
          const result = await this.withTimeout(cloud.call('report', {
            action: 'dailyBackfill', day }), 20000)
          done = result && result.done === true
          if (result && result.busy) await new Promise((resolve) => setTimeout(resolve, 500))
        }
        if (!done) throw new Error(day + ' 回填未完成，请稍后继续')
      }
      await this.loadAnalytics(this._analyticsRange.from, this._analyticsRange.to)
      await this.loadToday()
    } catch (error) {
      this._autoBackfillKey = ''
      this.setData({ analyticsState: 'incomplete',
        analyticsMessage: String(error && error.message || '补齐失败，请重试') })
    } finally {
      this.setData({ analyticsBackfillBusy: false, analyticsBackfillText: '' })
    }
  },

  onExportSummary(e) {
    if (this.data.exportBusy) {
      wx.showToast({ title: '报表正在生成，请稍候', icon: 'none' })
      return
    }
    if (!this.isTeamMember() || auth.getProfile().role !== 'owner') {
      wx.showToast({ title: '只有多人模式店长可导出', icon: 'none' })
      return
    }
    if (this.data.analyticsState !== 'ready' || !this._analyticsRange) {
      wx.showToast({ title: '请先补齐完整统计', icon: 'none' })
      return
    }
    const section = e.currentTarget.dataset.section
    const names = { overview: '经营总览', trend: '每日趋势',
      products: '商品销售', categories: '分类销售', inventory: '库存成本' }
    if (!names[section]) {
      wx.showToast({ title: '未知报表类型', icon: 'none' })
      return
    }
    return this.exportSummary(section, names[section])
  },

  onShareExportFile() {
    if (this.data.exportBusy) return
    if (!this._exportFile) {
      wx.showToast({ title: '请先生成报表', icon: 'none' })
      return
    }
    this.shareExportFile(this._exportFile.filePath, this._exportFile.fileName)
  },

  shareExportFile(filePath, fileName) {
    if (typeof wx.shareFileMessage !== 'function') {
      this.setData({ exportText: '文件已生成，但当前微信环境不支持文件转发' })
      wx.showModal({ title: '无法转发报表',
        content: 'CSV 已保存在小程序本机文件目录。请在支持文件转发的微信真机环境中重试。',
        showCancel: false })
      return
    }
    this.setData({ exportText: '报表已生成，正在打开微信文件转发…' })
    let finished = false
    const finish = (ok, response) => {
      if (finished) return
      finished = true
      if (ok) {
        this.setData({ exportText: '已转发：' + fileName })
        return
      }
      const message = String(response && response.errMsg || '')
      if (/cancel/i.test(message)) {
        this.setData({ exportText: '已生成报表，转发已取消；可点击下方按钮重试' })
        return
      }
      this.setData({ exportText: '已生成报表，但文件转发失败；可点击下方按钮重试' })
      wx.showModal({ title: '文件转发失败',
        content: message || '微信未能打开文件转发，请重试。', showCancel: false })
    }
    try {
      wx.shareFileMessage({
        filePath, fileName,
        success: (response) => finish(true, response),
        fail: (response) => finish(false, response),
        complete: (response) => {
          if (response && response.errMsg) {
            finish(/:ok$/.test(response.errMsg), response)
          }
        }
      })
    } catch (error) {
      finish(false, error)
    }
  },

  async exportSummary(section, name) {
    if (this.data.exportBusy) return
    this._exportFile = null
    this.setData({ exportBusy: true, exportFileReady: false,
      exportText: '正在生成' + name + '…' })
    try {
      if (!wx.env || !wx.env.USER_DATA_PATH ||
          typeof wx.getFileSystemManager !== 'function') throw new Error('当前微信环境不支持文件保存')
      const range = this._analyticsRange
      const parts = ['\uFEFF']
      let offset = 0
      let revision = ''
      for (let page = 0; page < 1000; page++) {
        const result = await this.withTimeout(cloud.call('report', {
          action: 'exportSummary', section, from: range.from, to: range.to,
          offset, revision }), 20000)
        if (!result || typeof result.content !== 'string' || !result.revision) {
          throw new Error('云端导出内容不完整')
        }
        if (revision && revision !== result.revision) throw new Error('导出期间统计发生变化，请重试')
        revision = result.revision
        parts.push(result.content)
        if (result.nextOffset === null) {
          const fileName = '摆摊收银台-' + name + '-' +
            reportAnalytics.dayKey(range.from) + '-' + reportAnalytics.dayKey(range.to - 1) + '.csv'
          const filePath = wx.env.USER_DATA_PATH + '/' + fileName
          wx.getFileSystemManager().writeFileSync(filePath, parts.join(''), 'utf8')
          this._exportFile = { filePath, fileName }
          this.setData({ exportFileReady: true,
            exportText: '报表已生成：' + fileName + '。点击下方按钮分享到微信保存。' })
          return
        }
        if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) {
          throw new Error('云端导出分页无效')
        }
        offset = result.nextOffset
        this.setData({ exportText: '正在生成' + name + '：' + offset + ' 行…' })
      }
      throw new Error('报表过大，请缩短日期范围')
    } catch (error) {
      const message = String(error && error.message || error)
      this.setData({ exportText: '导出失败：' + message })
      wx.showModal({ title: '导出失败', content: String(error && error.message || error),
        showCancel: false })
    } finally {
      this.setData({ exportBusy: false })
    }
  },

  withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('统计请求超时')), ms)
      Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        }
      )
    })
  },

  localCashierStats(from, to) {
    return cashierStats.aggregate(store.ordersBetween(from, to), {
      single: store.getMode() !== 'team',
      profileName: auth.getProfile().name
    }).rows
  },

  loadCashierStats(from, to, syncStoreToday) {
    const token = (this._cashierRequestToken || 0) + 1
    this._cashierRequestToken = token

    if (store.getMode() !== 'team') {
      this._cashierReceiptsComplete = false
      this._cashierRows = this.localCashierStats(from, to)
      this.setData({
        cashierLoading: false,
        cashierSourceText: '单人版本机统计',
        cashierSourceWarning: false
      })
      this.renderCashierStats()
      return Promise.resolve()
    }

    if (!cloud.enabled() || !cloud.getShopId()) {
      this.useLocalCashierFallback(from, to, token, syncStoreToday)
      return Promise.resolve()
    }

    this.setData({ cashierLoading: true, cashierSourceText: '正在读取云端完整统计…' })
    return this.withTimeout(
      cloud.call('report', { action: 'cashierStats', from, to }),
      10000
    )
      .then((data) => {
        if (token !== this._cashierRequestToken) return
        this._cashierReceiptsComplete = data && data.receiptsComplete === true
        this._cashierRows = data && Array.isArray(data.rows) ? data.rows : []
        this.setData({
          cashierLoading: false,
          cashierSourceText: '云端完整统计 · ' + this._cashierRows.length + ' 名收银员',
          cashierSourceWarning: false
        })
        this.applyPersonalCashierStats(data, syncStoreToday)
        this.applyStoreTurnover(data && data.totals, syncStoreToday)
        this.renderCashierStats()
        return data
      })
      .catch(() => {
        this.useLocalCashierFallback(from, to, token, syncStoreToday)
      })
  },

  useLocalCashierFallback(from, to, token, syncStoreToday) {
    if (token !== this._cashierRequestToken) return
    this._cashierReceiptsComplete = false
    this._cashierRows = this.localCashierStats(from, to)
    this.setData({
      cashierLoading: false,
      cashierSourceText: '云端暂不可用，以下来自本机缓存，数据可能不完整',
      cashierSourceWarning: true
    })
    this.markStoreTurnoverUnavailable(syncStoreToday)
    this.renderCashierStats()
  },

  applyStoreTurnover(totals, syncStoreToday, todayOnly) {
    if (!this.data.showStoreTurnover) return
    const raw = totals && totals.turnover
    const amount = Number(raw)
    if (raw === undefined || raw === null || raw === '' || !Number.isFinite(amount) || amount < 0) {
      this.markStoreTurnoverUnavailable(syncStoreToday)
      return
    }

    const count = Math.max(0, Math.round(Number(totals && totals.orderCount) || 0))
    const missingCost = Math.max(0, Math.round(Number(totals && totals.missingCost) || 0)) > 0
    const value = {
      state: 'ready',
      amountText: money.format(Math.round(amount)),
      countText: String(count),
      avgText: money.format(count ? Math.round(amount / count) : 0),
      profitText: missingCost
        ? '—'
        : money.format(Math.round(Number(totals && totals.profit) || 0)),
      missingCost
    }
    const patch = todayOnly ? {} : { storePeriodTurnover: value }
    if (syncStoreToday) patch.storeTodayTurnover = value
    this.setData(patch)
  },

  applyPersonalCashierStats(data, syncToday) {
    if (!this.data.showStoreTurnover || !data || !Array.isArray(data.rows)) return
    const row = data.rows.find((item) => item && item.isMe)
    if (!row) return
    const missingCost = Number(row.missingCost) > 0
    const summary = {
      sumText: money.format(Math.max(0, Math.round(Number(row.turnover) || 0))),
      countText: String(Math.max(0, Math.round(Number(row.orderCount) || 0))),
      avgText: money.format(Math.max(0, Math.round(Number(row.avg) || 0))),
      profitText: missingCost ? '—' : money.format(Math.round(Number(row.profit) || 0)),
      missingCost
    }
    const patch = {
      stat: Object.assign({}, this.data.stat, summary)
    }
    if (syncToday) patch.today = summary
    this.setData(patch)
  },

  applyTodayPersonalStats(summary) {
    if (!this.data.showStoreTurnover || !summary) return
    const missingCost = Number(summary.missingCost) > 0
    this.setData({
      today: {
        sumText: money.format(Math.max(0, Math.round(Number(summary.turnover) || 0))),
        countText: String(Math.max(0, Math.round(Number(summary.orderCount) || 0))),
        avgText: money.format(Math.max(0, Math.round(Number(summary.avg) || 0))),
        profitText: missingCost
          ? '—'
          : money.format(Math.round(Number(summary.profit) || 0)),
        missingCost
      }
    })
  },

  markStoreTurnoverUnavailable(syncStoreToday) {
    if (!this.data.showStoreTurnover) return
    const unavailable = { state: 'error', amountText: '' }
    const patch = { storePeriodTurnover: unavailable }
    if (syncStoreToday) patch.storeTodayTurnover = unavailable
    this.setData(patch)
  },

  loadStoreTodayTurnover(from, to) {
    const token = (this._storeTodayRequestToken || 0) + 1
    this._storeTodayRequestToken = token

    if (!this.data.showStoreTurnover || !cloud.enabled() || !cloud.getShopId()) {
      if (this.data.showStoreTurnover) {
        this.setData({ storeTodayTurnover: { state: 'error', amountText: '' } })
      }
      return Promise.resolve()
    }

    return this.withTimeout(cloud.call('report', { action: 'turnover', from, to }), 10000)
      .then((data) => {
        if (token !== this._storeTodayRequestToken || !this.data.showStoreTurnover) return
        this.applyTodayPersonalStats(data && data.my)
        this.applyStoreTurnover(
          data && data.store
            ? data.store
            : data
            ? { turnover: data.turnover }
            : null,
          true,
          true
        )
      })
      .catch(() => {
        if (token !== this._storeTodayRequestToken || !this.data.showStoreTurnover) return
        this.setData({ storeTodayTurnover: { state: 'error', amountText: '' } })
      })
  },

  renderCashierStats() {
    const source = (this._cashierRows || []).slice()
    const sort = this.data.cashierSort
    const receivedKnown = this._cashierReceiptsComplete === true
    source.sort((a, b) => {
      if (sort === 'profit' && !!a.missingCost !== !!b.missingCost) {
        return a.missingCost ? 1 : -1
      }
      const sortKey = sort === 'received' && !receivedKnown ? 'turnover' : sort
      return Number(b[sortKey] || 0) - Number(a[sortKey] || 0) || Number(b.turnover || 0) - Number(a.turnover || 0)
    })

    const metricTotal =
      sort === 'profit'
        ? 0
        : source.reduce(
            (total, row) => total + Math.max(0, Number(row && row[sort]) || 0),
            0
          )
    const maxProfitMagnitude = source.reduce(
      (max, row) =>
        row && !row.missingCost
          ? Math.max(max, Math.abs(Number(row.profit) || 0))
          : max,
      0
    )

    const rows = source.map((row, index) => {
      const metricValue = sort === 'received' && !receivedKnown ? 0 : Math.max(0, Number(row[sort]) || 0)
      const share = metricTotal ? Math.round((metricValue / metricTotal) * 100) : 0
      const profitKnown = !row.missingCost
      const metric =
        sort === 'received'
          ? { text: receivedKnown ? '¥' + money.format(row.received || 0) : '—', label: '实收额' }
          : sort === 'orderCount'
          ? { text: String(Math.max(0, Number(row.orderCount) || 0)), label: '订单数' }
          : sort === 'profit'
          ? {
              text: profitKnown ? '¥' + money.format(row.profit || 0) : '—',
              label: profitKnown ? '毛利' : '毛利（成本未知）'
            }
          : { text: '¥' + money.format(row.turnover || 0), label: '成交额' }
      const shareWidth =
        sort === 'profit'
          ? profitKnown && maxProfitMagnitude
            ? Math.max(2, Math.round((Math.abs(Number(row.profit) || 0) / maxProfitMagnitude) * 100))
            : 2
          : Math.max(2, Math.min(100, share))

      return {
        id: row.id || 'cashier_' + index,
        rank: index + 1,
        name: row.name || '未命名收银员',
        initial: String(row.name || '?').slice(0, 1),
        roleText: row.departed
          ? '已离店'
          : row.role === 'owner'
          ? '店长'
          : row.role === 'staff'
          ? '店员'
          : '收银员',
        isMe: !!row.isMe,
        turnoverText: money.format(row.turnover || 0),
        receivedText: receivedKnown ? '¥' + money.format(row.received || 0) : '—',
        orderCount: Math.max(0, Number(row.orderCount) || 0),
        itemCountText: String(Math.max(0, Number(row.itemCount) || 0)),
        avgText: money.format(row.avg || 0),
        profitText: row.missingCost ? '—' : money.format(row.profit || 0),
        missingCost: !!row.missingCost,
        unsettledText: money.format(row.unsettledAmount || 0),
        unsettledCount: Math.max(0, Number(row.unsettledCount) || 0),
        voidText: money.format(row.voidAmount || 0),
        voidCount: Math.max(0, Number(row.voidCount) || 0),
        metricText: metric.text,
        metricLabel: metric.label,
        share,
        shareText: sort === 'received' && !receivedKnown
          ? '历史实收不可追溯'
          : sort === 'profit' ? (profitKnown ? '按毛利排名' : '成本未知') : metric.label + '占比 ' + share + '%',
        showShare: sort !== 'profit' && (sort !== 'received' || receivedKnown),
        shareWidth,
        expanded: this.data.cashierExpandedId === (row.id || 'cashier_' + index)
      }
    })
    this.setData({
      cashierRows: this.data.cashierListExpanded ? rows : rows.slice(0, 3),
      cashierEmpty: rows.length === 0,
      cashierHasMore: rows.length > 3,
      cashierHiddenCount: Math.max(0, rows.length - 3)
    })
  },

  goDetail(e) {
    wx.navigateTo({ url: '/pages/orders/detail?id=' + e.currentTarget.dataset.id })
  }
})
