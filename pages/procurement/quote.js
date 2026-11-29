const procurement = require('../../core/procurement')
const money = require('../../core/money')

function errorMessage(error) {
  wx.showModal({ title: '报价操作失败', content: String(error && error.message || error), showCancel: false })
}

function amount(text, label, required) {
  const parsed = money.parseInput(text, { allowEmpty: !required, maxFen: 1000000000 })
  if (!parsed.ok || (required && parsed.value <= 0)) throw new Error(label + '请输入合法金额，最多两位小数')
  return parsed.value
}

Page({
  data: {
    supplier: '', unitPriceText: '', minQtyText: '1', freightText: '0',
    packingText: '0', otherText: '0', discountText: '0', lossText: '0', quotedOn: '', note: '',
    quoteId: '', preview: { valid: false }, previewError: ''
  },
  onLoad(options) {
    this.candidateId = String(options && options.candidateId || '')
    this.quoteId = String(options && options.id || '')
    try {
      const item = procurement.load().candidates.find((row) => row.id === this.candidateId)
      if (!item) throw new Error('候选品不存在')
      if (!this.quoteId) return
      const quote = item.quotes.find((row) => row.id === this.quoteId)
      if (!quote) throw new Error('报价不存在')
      this.setData({
        quoteId: quote.id, supplier: quote.supplier,
        unitPriceText: money.toInput(quote.unitPrice), minQtyText: String(quote.minQty),
        freightText: money.toInput(quote.freight), packingText: money.toInput(quote.packingPerUnit),
        otherText: money.toInput(quote.otherTotal),
        discountText: money.toInput(quote.discountTotal || 0),
        lossText: String(quote.lossPercent),
        quotedOn: quote.quotedOn, note: quote.note
      })
      this.refreshPreview()
    } catch (error) { errorMessage(error) }
  },
  onFieldInput(event) {
    this.setData({ [event.currentTarget.dataset.field]: event.detail.value })
    this.refreshPreview()
  },
  buildQuote() {
    const d = this.data
    return {
      id: this.quoteId || undefined,
      supplier: d.supplier,
      unitPrice: amount(d.unitPriceText, '采购单价', true),
      minQty: Number(d.minQtyText),
      freight: amount(d.freightText, '整批运费', false),
      packingPerUnit: amount(d.packingText, '单件包装费', false),
      otherTotal: amount(d.otherText, '其他费用', false),
      discountTotal: amount(d.discountText, '整批优惠', false),
      lossPercent: Number(d.lossText),
      quotedOn: d.quotedOn, note: d.note
    }
  },
  refreshPreview() {
    try {
      const item = procurement.load().candidates.find((row) => row.id === this.candidateId)
      if (!item) return
      const offer = this.buildQuote()
      const result = procurement.calculate(item, offer)
      if (!result.valid) {
        this.setData({ preview: { valid: false }, previewError: result.reason })
        return
      }
      this.setData({ previewError: '', preview: {
        valid: true, quantity: result.quantity, usableQty: result.usableQty,
        totalText: money.format(result.total), unitCostText: money.format(result.unitCost),
        unitProfitText: result.unitProfit === null ? '—' : '¥' + money.format(result.unitProfit),
        marginText: result.margin === null ? '—' : result.margin + '%',
        forecastProfitText: result.forecastProfit === null ? '—' : '¥' + money.format(result.forecastProfit),
        unsoldText: result.unsoldQty === null ? '—' : result.unsoldQty + ' 件 / ¥' + money.format(result.unsoldCapital)
      } })
    } catch (error) {
      this.setData({
        preview: { valid: false },
        previewError: this.data.unitPriceText ? String(error && error.message || error) : ''
      })
    }
  },
  saveQuote() {
    try {
      const saved = procurement.upsertQuote(this.candidateId, this.buildQuote())
      this.quoteId = saved.id
      wx.showToast({ title: '已保存到本机' })
      wx.navigateBack()
    } catch (error) { errorMessage(error) }
  },
  deleteQuote() {
    wx.showModal({
      title: '删除报价？', content: '仅删除这份本机报价。',
      confirmText: '删除', confirmColor: '#E5484D',
      success: (result) => {
        if (!result.confirm) return
        try { procurement.removeQuote(this.candidateId, this.quoteId); wx.navigateBack() }
        catch (error) { errorMessage(error) }
      }
    })
  }
})
