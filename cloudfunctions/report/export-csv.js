// 只构造汇总 CSV。文本字段在服务端转义，避免表格软件执行公式。
function safe(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  let text = String(value === null || value === undefined ? '' : value)
  if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text
  return '"' + text.replace(/"/g, '""') + '"'
}
function line(values) { return values.map(safe).join(',') + '\r\n' }
function sectionRows(section, data, inventory) {
  const store = data.store || {}
  if (section === 'overview') return [
    ['指标', '数值'],
    ['成交额（分）', store.turnover], ['已确认实收（分）', store.receipts],
    ['订单数', store.orderCount], ['销售件数', store.itemCount],
    ['优惠额（分）', store.discount], ['成本（分）', store.cost],
    ['毛利（分）', store.profit], ['成本未知订单数', store.missingCost],
    ['撤单数（非退款）', store.voidCount], ['撤单额（分）', store.voidAmount]
  ]
  if (section === 'trend') return [['日期', '成交额（分）', '订单数', '件数', '毛利（分）', '已确认实收（分）']]
    .concat((data.days || []).map((row) => [row.day, row.store.turnover,
      row.store.orderCount, row.store.itemCount, row.store.profit, row.store.receipts]))
  if (section === 'products') return [['商品ID', '下单时商品名', '下单时分类', '件数', '成交额（分）', '优惠额（分）', '成本（分）', '毛利（分）', '成本未知行数']]
    .concat((store.goods || []).map((row) => [row.goodsId, row.name, row.categoryName,
      row.qty, row.amount, row.discount, row.missingCost ? '' : row.cost,
      row.missingCost ? '' : row.amount - row.cost, row.missingCost]))
  if (section === 'categories') return [['分类ID', '下单时分类名', '件数', '成交额（分）', '优惠额（分）', '成本（分）', '毛利（分）', '成本未知行数']]
    .concat((store.categories || []).map((row) => [row.categoryId, row.name,
      row.qty, row.amount, row.discount, row.missingCost ? '' : row.cost,
      row.missingCost ? '' : row.amount - row.cost, row.missingCost]))
  if (section === 'inventory') {
    const total = inventory && inventory.totals || {}
    const items = inventory && inventory.items || []
    const byCategory = Object.create(null)
    ;(store.movements || []).forEach((row) => {
      const key = JSON.stringify([row.type, row.categoryId || 'history_unknown',
        row.categoryName || '历史分类未知'])
      if (!byCategory[key]) byCategory[key] = {
        type: row.type, name: row.categoryName || '历史分类未知',
        qty: 0, amount: 0, count: 0
      }
      byCategory[key].qty += Number(row.qty) || 0
      byCategory[key].amount += Number(row.amount) || 0
      byCategory[key].count += Number(row.count) || 0
    })
    return [
      ['类型', '名称', '数量', '金额（分）', '说明'],
      ['当前库存', '在手量', total.onHand, '', '截至导出时'],
      ['当前库存', '有效预留', total.reserved, '', '截至导出时'],
      ['当前库存', '可售量', total.available, '', '截至导出时'],
      ['当前库存', '已知库存价值', '', total.knownValue, '成本未知商品未计入'],
      ['当前库存', '成本未知商品数', total.missingCostSku, '', ''],
      ['当前库存', '低库存／缺货商品数', String(total.lowStockSku || 0) + '／' + String(total.outOfStockSku || 0), '', ''],
      ['期间分析', '库存周转率', '', '', '缺少可信期初价值快照，数据不足']
    ].concat(items.map((item) => [
      '当前商品库存', item.name, item.onHand,
      item.known ? item.value : '',
      '可售 ' + item.available + ' 件；有效预留 ' + item.reserved + ' 件；商品ID ' + item.id
    ])).concat(Object.values(byCategory).map((row) => [
      '期间分类变动', row.type + ' · ' + row.name, row.qty, row.amount, row.count + ' 笔'
    ])).concat((store.movements || []).map((row) => [
      '期间变动', row.type + ' · ' + row.name, row.qty, row.amount, row.goodsId]))
  }
  throw Object.assign(new Error('未知导出报表'), { code: 'BAD_SECTION' })
}
function build(section, data, inventory, offset, size) {
  const rows = sectionRows(section, data, inventory)
  const start = Math.max(0, Math.round(Number(offset) || 0))
  const limit = Math.max(1, Math.min(150, Math.round(Number(size) || 100)))
  if (start > rows.length) throw Object.assign(new Error('导出游标无效'), { code: 'BAD_CURSOR' })
  const header = start === 0 ? [
    ['报表', section], ['开始日期（北京时间）', data.from],
    ['结束日期（北京时间，左闭右开）', data.to],
    ['生成时间', new Date(data.generatedAt).toISOString()],
    ['口径', '仅已成交未撤单订单；撤单不等于退款；金额单位为分'],
    ['实收历史可追溯', data.receiptsComplete ? '是' : '否'],
    ['库存流水历史完整', data.inventoryComplete ? '是' : '否'],
    ['成本未知订单数', data.store && data.store.missingCost || 0],
    []
  ] : []
  const end = Math.min(rows.length, start + limit)
  return { content: header.concat(rows.slice(start, end)).map(line).join(''),
    nextOffset: end < rows.length ? end : null, totalRows: rows.length }
}
module.exports = { safe, sectionRows, build }
