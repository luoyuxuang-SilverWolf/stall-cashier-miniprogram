const assert = require('assert')

function run() {
  const values = {}
  const previous = global.wx
  const previousPage = global.Page
  let readFailure = false
  let removeFailure = false
  let writes = 0
  global.wx = {
    getStorageSync(key) {
      if (readFailure) throw new Error('storage read failed')
      return values[key]
    },
    setStorageSync(key, value) { writes++; values[key] = JSON.parse(JSON.stringify(value)) },
    removeStorageSync(key) {
      if (removeFailure) throw new Error('storage remove failed')
      delete values[key]
    }
  }
  try {
    const procurement = require('../core/procurement')
    const item = procurement.upsertCandidate({
      name: '钥匙扣', spec: '蓝色', category: '饰品', targetPrice: 1000,
      forecastQty: 10, status: 'candidate', decision: ''
    })
    const offer = procurement.upsertQuote(item.id, {
      supplier: '供货商甲', unitPrice: 400, minQty: 12, freight: 1200,
      packingPerUnit: 50, otherTotal: 600, lossPercent: 0,
      quotedOn: '2026-11-05', note: ''
    })
    const stored = procurement.load().candidates[0]
    const calculated = procurement.calculate(stored, offer)
    assert.strictEqual(calculated.quantity, 12)
    assert.strictEqual(calculated.total, 7200)
    assert.strictEqual(calculated.unitCost, 600)
    assert.strictEqual(calculated.forecastProfit, 4000)
    assert.strictEqual(calculated.unsoldCapital, 1200)
    assert.strictEqual(calculated.margin, 40)
    assert.strictEqual(procurement.bestQuote(stored).offer.id, offer.id)
    const withLoss = procurement.calculate(stored, {
      unitPrice: 100, minQty: 1, freight: 0, packingPerUnit: 0,
      otherTotal: 0, discountTotal: 0, lossPercent: 10
    })
    assert.strictEqual(withLoss.quantity, 12, '预计销量为 10 且损耗 10% 时须采购 12 件')
    assert.strictEqual(withLoss.usableQty, 10)
    assert.strictEqual(withLoss.forecastProfit, 8800)
    const discounted = procurement.calculate(stored, Object.assign({}, offer, { discountTotal: 500 }))
    assert.strictEqual(discounted.total, 6700, '整批优惠应减少实际总投入')
    assert.strictEqual(discounted.unitCost, 559)
    const huge = procurement.calculate(Object.assign({}, stored, { forecastQty: 1000000 }),
      Object.assign({}, offer, { unitPrice: 1000000000 }))
    assert.strictEqual(huge.valid, false, '单份超大报价不应让整页统计崩溃')
    assert.strictEqual(Object.keys(values).length, 1, '采购草稿只应写入专用本地键')
    assert.ok(values['stall:procurement_v1'])
    const backup = procurement.exportText()
    procurement.removeCandidate(item.id)
    assert.strictEqual(procurement.load().candidates.length, 0)
    procurement.importText(backup)
    assert.strictEqual(procurement.load().candidates.length, 1)
    const previousBackup = JSON.parse(backup)
    delete previousBackup.candidates[0].quotes[0].discountTotal
    procurement.importText(JSON.stringify(previousBackup))
    assert.strictEqual(procurement.load().candidates[0].quotes[0].discountTotal, 0,
      '升级前的本机报价应默认无优惠，仍可导入')
    assert.throws(() => procurement.importText('{"kind":"bad"}'))
    assert.strictEqual(procurement.load().candidates.length, 1, '无效备份不得覆盖现有资料')
    const brokenBackup = JSON.parse(backup)
    brokenBackup.candidates[0].quotes = { bad: true }
    assert.throws(() => procurement.importText(JSON.stringify(brokenBackup)), /报价列表格式/,
      '报价列表损坏时必须拒绝导入，不能悄悄丢失报价')
    assert.strictEqual(procurement.load().candidates[0].quotes.length, 1)
    assert.throws(() => procurement.upsertQuote(item.id, {
      supplier: '错误报价', unitPrice: -1, minQty: 1, freight: 0,
      packingPerUnit: 0, otherTotal: 0, lossPercent: 0
    }))
    assert.strictEqual(procurement.load().candidates[0].quotes.length, 1)
    assert.throws(() => procurement.upsertQuote(item.id, Object.assign({}, offer, {
      id: undefined, supplier: '优惠超额', discountTotal: 999999
    })), '优惠超额不得写入报价')
    const unknown = Object.assign({}, stored, { targetPrice: null, forecastQty: null })
    const noEstimate = procurement.calculate(unknown, offer)
    assert.strictEqual(noEstimate.margin, null, '缺少目标售价时不得猜测毛利率')
    assert.strictEqual(noEstimate.forecastProfit, null, '缺少预计销量时不得猜测利润')
    let pageDefinition
    global.Page = (definition) => { pageDefinition = definition }
    const comparePath = require.resolve('../pages/procurement/compare')
    delete require.cache[comparePath]
    require(comparePath)
    delete require.cache[comparePath]
    const comparePage = Object.assign({}, pageDefinition, {
      data: Object.assign({}, pageDefinition.data),
      setData(patch) { this.data = Object.assign({}, this.data, patch) }
    })
    comparePage.data.budgetText = '错误预算'
    comparePage.refresh()
    assert.match(comparePage.data.budgetError, /合法金额/,
      '预算无效时必须解释原因，不能只展示空报价列表')
    comparePage.data.budgetText = '1000'
    comparePage.refresh()
    assert.strictEqual(comparePage.data.budgetError, '')
    assert.strictEqual(comparePage.data.rows.length, 1)
    const quotePath = require.resolve('../pages/procurement/quote')
    delete require.cache[quotePath]
    require(quotePath)
    delete require.cache[quotePath]
    const quotePage = Object.assign({}, pageDefinition, {
      candidateId: item.id,
      data: Object.assign({}, pageDefinition.data, { unitPriceText: '错误报价' }),
      setData(patch) { this.data = Object.assign({}, this.data, patch) }
    })
    quotePage.refreshPreview()
    assert.match(quotePage.data.previewError, /合法金额/,
      '报价格式错误时应在测算区域提示原因')
    const beforeFailedRead = JSON.stringify(values['stall:procurement_v1'])
    const beforeWrites = writes
    readFailure = true
    assert.throws(() => procurement.upsertCandidate({ name: '新候选品' }), /读取失败/,
      '本机读取异常时必须阻止保存，防止覆盖原有草稿')
    readFailure = false
    assert.strictEqual(writes, beforeWrites)
    assert.strictEqual(JSON.stringify(values['stall:procurement_v1']), beforeFailedRead)
    removeFailure = true
    assert.throws(() => procurement.clear(), /未能清空/,
      '本机删除失败时不得报告已清空')
    removeFailure = false
    assert.strictEqual(JSON.stringify(values['stall:procurement_v1']), beforeFailedRead)
    procurement.clear()
    assert.strictEqual(procurement.load().candidates.length, 0)
    assert.strictEqual(Object.keys(values).length, 0, '清空采购草稿应删除本机专用键')
  } finally {
    global.wx = previous
    global.Page = previousPage
  }
}

module.exports = { run }
