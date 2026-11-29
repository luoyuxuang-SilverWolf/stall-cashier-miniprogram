// 云端报表不可用时的本地降级统计。只使用当前缓存，因此多人版必须标记“可能不完整”。

function number(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function aggregate(orders, options) {
  const single = !!(options && options.single)
  const profileName = String((options && options.profileName) || '').trim()
  const map = {}

  function rowFor(order) {
    const operator = single ? 'local' : String(order.operator || '')
    const key = operator || 'unknown'
    if (!map[key]) {
      map[key] = {
        id: key,
        name: single
          ? profileName || '本机收银'
          : String(order.operatorName || '').trim() || '历史订单/未知收银员',
        role: single ? 'owner' : '',
        active: true,
        departed: false,
        isMe: single,
        turnover: 0,
        received: 0,
        orderCount: 0,
        itemCount: 0,
        avg: 0,
        profit: 0,
        missingCost: 0,
        unsettledAmount: 0,
        unsettledCount: 0,
        voidAmount: 0,
        voidCount: 0,
        share: 0
      }
    }
    return map[key]
  }

  ;(orders || []).forEach((order) => {
    if (!order || (order.status !== 'paid' && order.status !== 'void')) return
    const row = rowFor(order)
    const amount = Math.max(0, Math.round(number(order.receivable)))
    if (order.status === 'void') {
      row.voidAmount += amount
      row.voidCount++
      return
    }
    if (order.status !== 'paid') return
    row.turnover += amount
    row.orderCount++
    row.itemCount += Math.max(0, number(order.itemCount))
    if (order.profit === null || order.profit === undefined) row.missingCost++
    else row.profit += Math.round(number(order.profit))
    if (order.payMethod === 'credit' && !order.settled) {
      row.unsettledAmount += amount
      row.unsettledCount++
    }
  })

  const rows = Object.keys(map).map((key) => {
    const row = map[key]
    row.received = Math.max(0, row.turnover - row.unsettledAmount)
    row.avg = row.orderCount ? Math.round(row.turnover / row.orderCount) : 0
    return row
  })
  const totalTurnover = rows.reduce((sum, row) => sum + row.turnover, 0)
  rows.forEach((row) => {
    row.share = totalTurnover ? Math.round((row.turnover / totalTurnover) * 100) : 0
  })
  return { rows }
}

module.exports = { aggregate }
