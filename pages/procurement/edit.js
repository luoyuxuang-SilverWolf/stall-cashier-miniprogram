const procurement = require('../../core/procurement')
const money = require('../../core/money')

const statusOptions = [
  { value: 'candidate', label: '待选' },
  { value: 'selected', label: '已选' },
  { value: 'rejected', label: '放弃' }
]

function message(error) {
  wx.showModal({ title: '保存失败', content: String(error && error.message || error), showCancel: false })
}

Page({
  data: {
    candidateId: '', name: '', spec: '', category: '', targetPriceText: '', forecastQtyText: '',
    decision: '', statusIndex: 0, statusOptions, quotes: []
  },
  onLoad(options) { this.candidateId = String(options && options.id || '') },
  onShow() { if (this.candidateId) this.loadCandidate() },
  loadCandidate() {
    try {
      const item = procurement.load().candidates.find((row) => row.id === this.candidateId)
      if (!item) throw new Error('候选品不存在')
      this.setData({
        candidateId: item.id, name: item.name, spec: item.spec, category: item.category,
        targetPriceText: item.targetPrice === null ? '' : money.toInput(item.targetPrice),
        forecastQtyText: item.forecastQty === null ? '' : String(item.forecastQty),
        decision: item.decision,
        statusIndex: Math.max(0, statusOptions.findIndex((option) => option.value === item.status)),
        quotes: item.quotes.map((quote) => {
          const result = procurement.calculate(item, quote)
          return {
            id: quote.id, supplier: quote.supplier, minQty: quote.minQty,
            unitPriceText: money.format(quote.unitPrice),
            unitCostText: result.valid ? '¥' + money.format(result.unitCost) : '—'
          }
        })
      })
    } catch (error) { message(error) }
  },
  onFieldInput(event) { this.setData({ [event.currentTarget.dataset.field]: event.detail.value }) },
  onStatusChange(event) { this.setData({ statusIndex: Number(event.detail.value) }) },
  saveCandidate() {
    const price = money.parseInput(this.data.targetPriceText, { allowEmpty: true, maxFen: 1000000000 })
    if (!price.ok) throw new Error('目标售价请输入合法金额，最多两位小数')
    const qtyText = String(this.data.forecastQtyText || '').trim()
    const forecastQty = qtyText ? Number(qtyText) : null
    const input = {
      id: this.candidateId || undefined,
      name: this.data.name, spec: this.data.spec, category: this.data.category,
      targetPrice: price.empty ? null : price.value,
      forecastQty,
      status: statusOptions[this.data.statusIndex].value,
      decision: this.data.decision
    }
    const saved = procurement.upsertCandidate(input)
    this.candidateId = saved.id
    this.setData({ candidateId: saved.id })
    return saved
  },
  saveAndReturn() {
    try { this.saveCandidate(); wx.showToast({ title: '已保存到本机' }); wx.navigateBack() }
    catch (error) { message(error) }
  },
  addQuote() {
    try {
      this.saveCandidate()
      wx.navigateTo({ url: '/pages/procurement/quote?candidateId=' + encodeURIComponent(this.candidateId) })
    } catch (error) { message(error) }
  },
  openQuote(event) {
    try {
      this.saveCandidate()
      wx.navigateTo({
        url: '/pages/procurement/quote?candidateId=' + encodeURIComponent(this.candidateId) +
          '&id=' + encodeURIComponent(event.currentTarget.dataset.id)
      })
    } catch (error) { message(error) }
  },
  deleteCandidate() {
    wx.showModal({
      title: '删除候选品？', content: '相关报价也会从本机删除。仓库与订单不受影响。',
      confirmText: '删除', confirmColor: '#E5484D',
      success: (result) => {
        if (!result.confirm) return
        try { procurement.removeCandidate(this.candidateId); wx.navigateBack() }
        catch (error) { message(error) }
      }
    })
  }
})
