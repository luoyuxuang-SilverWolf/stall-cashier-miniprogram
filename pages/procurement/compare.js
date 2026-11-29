const procurement = require('../../core/procurement')
const money = require('../../core/money')

const sortOptions = [
  { key: 'unitCost', label: '单件到手成本：低到高', ascending: true },
  { key: 'margin', label: '毛利率：高到低', ascending: false },
  { key: 'total', label: '总投入：低到高', ascending: true },
  { key: 'forecastProfit', label: '预计利润：高到低', ascending: false }
]
const STATUS = { candidate: '待选', selected: '已选', rejected: '放弃' }

Page({
  data: { sortOptions, sortIndex: 0, budgetText: '', budgetError: '', rows: [] },
  onShow() { this.refresh() },
  onPullDownRefresh() { this.refresh(); wx.stopPullDownRefresh() },
  onSortChange(event) { this.setData({ sortIndex: Number(event.detail.value) }); this.refresh() },
  onBudgetInput(event) { this.setData({ budgetText: event.detail.value }); this.refresh() },
  openCandidate(event) { wx.navigateTo({ url: '/pages/procurement/edit?id=' + encodeURIComponent(event.currentTarget.dataset.id) }) },
  refresh() {
    try {
      const budget = money.parseInput(this.data.budgetText, { allowEmpty: true, maxFen: 1000000000 })
      if (!budget.ok) {
        this.setData({ rows: [], budgetError: '预算请输入合法金额，最多两位小数' })
        return
      }
      const option = sortOptions[this.data.sortIndex]
      const data = procurement.load()
      const rows = []
      data.candidates.forEach((item) => item.quotes.forEach((offer) => {
        const result = procurement.calculate(item, offer)
        if (!result.valid || (!budget.empty && result.total > budget.value)) return
        rows.push({ item, offer, result })
      }))
      rows.sort((left, right) => {
        const a = left.result[option.key]
        const b = right.result[option.key]
        if (a === null && b !== null) return 1
        if (b === null && a !== null) return -1
        const difference = (a || 0) - (b || 0)
        return (option.ascending ? difference : -difference) || left.item.name.localeCompare(right.item.name)
      })
      this.setData({ budgetError: '', rows: rows.map(({ item, offer, result }) => ({
        key: item.id + ':' + offer.id,
        candidateId: item.id, name: item.name, spec: item.spec, supplier: offer.supplier,
        statusText: STATUS[item.status], quantity: result.quantity, usableQty: result.usableQty,
        unitCostText: money.format(result.unitCost), totalText: money.format(result.total),
        unitProfitText: result.unitProfit === null ? '—' : '¥' + money.format(result.unitProfit),
        marginText: result.margin === null ? '—' : result.margin + '%',
        salesText: result.salesQty === null ? '—' : result.salesQty + ' 件',
        forecastProfitText: result.forecastProfit === null ? '—' : '¥' + money.format(result.forecastProfit),
        unsoldText: result.unsoldQty === null ? '—' : result.unsoldQty + ' 件 / ¥' + money.format(result.unsoldCapital)
      })) })
    } catch (error) {
      wx.showModal({ title: '测算失败', content: String(error && error.message || error), showCancel: false })
    }
  }
})
