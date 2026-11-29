const store = require('../../core/store')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const sync = require('../../core/sync')
const access = require('../../core/access')

const TYPES = [
  { key: 'all', name: '全部' },
  { key: 'restock', name: '入库' },
  { key: 'sale', name: '销售' },
  { key: 'adjust', name: '盘点' },
  { key: 'revalue', name: '成本重估' },
  { key: 'void', name: '撤单' }
]

const TYPE_NAME = {
  restock: '入库',
  sale: '销售',
  adjust: '盘点',
  revalue: '成本重估',
  void: '撤单'
}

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
    types: TYPES,
    type: 'all',
    groups: [],
    empty: true,
    historyLoading: false,
    historyHasMore: false,
    historyError: '',
    isTeam: false,
    title: '库存流水'
  },

  onLoad(options) {
    if (!access.guard('viewMovements', '未开放库存流水权限')) {
      wx.navigateBack()
      return
    }
    this.goodsId = options.id || ''

    if (this.goodsId) {
      const g = store.findGoods(this.goodsId)
      if (g) {
        this.setData({ title: g.name + ' · 流水' })
        wx.setNavigationBarTitle({ title: g.name })
      }
    } else {
      wx.setNavigationBarTitle({ title: '库存流水' })
    }
  },

  onShow() {
    this.reload()
  },

  onType(e) {
    this.setData({ type: e.currentTarget.dataset.key }, () => this.reload())
  },

  onReachBottom() {
    if (this.data.isTeam && this.data.historyHasMore) this.loadCloudHistory(false)
  },

  loadMore() {
    if (this.data.historyHasMore) this.loadCloudHistory(false)
  },

  retryHistory() {
    this.loadCloudHistory(!this._historyCursor)
  },

  reload() {
    if (store.getMode() === 'team') {
      this.setData({ isTeam: true })
      return this.loadCloudHistory(true)
    }
    this.setData({ isTeam: false })
    const logs = store.getLogs({
      goodsId: this.goodsId,
      type: this.data.type
    })
    this.renderLogs(logs)
  },

  loadCloudHistory(reset) {
    if (reset) {
      this._historyToken = (this._historyToken || 0) + 1
      this._historyLogs = []
      this._historyCursor = null
      this._historyBusy = false
      this.setData({ groups: [], empty: false, historyHasMore: false, historyError: '' })
    }
    if (this._historyBusy) return Promise.resolve()
    const token = this._historyToken
    this._historyBusy = true
    this.setData({ historyLoading: true, historyError: '' })
    return cloud.call('sync', { action: 'movementHistory', cursor: this._historyCursor })
      .then((page) => {
        if (token !== this._historyToken) return
        this._historyCursor = page.cursor || null
        ;(page.movements || []).forEach((outbox) => {
          ;(outbox.events || []).forEach((event, index) => {
            this._historyLogs.push({
              id: String(outbox._id || '') + '_' + index,
              createdAt: Number(outbox.createdAt) || 0,
              goodsId: event.goodsId || '',
              name: event.name || '',
              type: event.type || outbox.action || '',
              delta: Number(event.qtyDelta) || 0,
              after: Number(event.afterQty) || 0,
              amount: Number(event.valueDelta) || 0,
              remark: event.remark || '',
              operatorName: outbox.operatorName || ''
            })
          })
        })
        const visible = this._historyLogs.filter((item) =>
          (!this.goodsId || item.goodsId === this.goodsId) &&
          (this.data.type === 'all' || item.type === this.data.type))
        this.renderLogs(visible)
        this.setData({ historyHasMore: !!page.hasMore })
      }).catch((error) => {
        if (token !== this._historyToken) return
        this.setData({ historyError: '云端库存流水暂不可用，请稍后重试' })
        if (sync.handleMembershipError(error)) return
        sync.handleNameConflict(error)
      }).finally(() => {
        if (token !== this._historyToken) return
        this._historyBusy = false
        this.setData({ historyLoading: false })
      })
  },

  renderLogs(logs) {

    const now = Date.now()
    const todayKey = store.dayKey(now)
    const yestKey = store.dayKey(now - DAY)

    const map = {}
    const groups = []

    logs.forEach((l) => {
      const k = store.dayKey(l.createdAt)
      let g = map[k]
      if (!g) {
        let label = k
        if (k === todayKey) label = '今天'
        else if (k === yestKey) label = '昨天'
        else {
          const d = new Date(l.createdAt)
          label = d.getMonth() + 1 + '月' + d.getDate() + '日'
        }
        g = { date: k, label, items: [] }
        map[k] = g
        groups.push(g)
      }

      g.items.push({
        id: l.id,
        time: timeText(l.createdAt),
        name: l.name,
        typeName: TYPE_NAME[l.type] || l.type,
        typeKey: l.type,
        deltaText: (l.delta > 0 ? '+' : '') + l.delta,
        deltaUp: l.delta > 0,
        afterText: String(l.after),
        amountText: money.format(Math.abs(l.amount || 0)),
        remark: l.remark || '',
        operatorName: l.operatorName || ''
      })
    })

    this.setData({ groups, empty: logs.length === 0 })
  }
})
