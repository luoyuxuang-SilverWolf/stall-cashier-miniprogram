const crypto = require('crypto')

const DAY = 86400000
const MAX_RANGE = 31 * DAY

function number(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function normalizeRange(event, now) {
  const to = Math.min(Math.round(number(event && event.to)) || now, now + 5 * 60 * 1000)
  const from = Math.max(0, Math.round(number(event && event.from)))
  if (!from || from >= to || to - from > MAX_RANGE) {
    const error = new Error('统计时间范围不正确，最多支持近 31 天')
    error.code = 'BAD_RANGE'
    throw error
  }
  return { from, to }
}

function safeId(shopId, operator) {
  return crypto
    .createHash('sha256')
    .update(String(shopId || '') + ':' + String(operator || 'unknown'))
    .digest('hex')
    .slice(0, 20)
}

// CloudBase 聚合查询 end() 返回 list；保留 data 兼容不同 SDK 版本和模拟器。
function aggregateRows(result) {
  if (result && Array.isArray(result.list)) return result.list
  if (result && Array.isArray(result.data)) return result.data
  return []
}

function salesBreakdownMatch(member, openid, createdAt) {
  const match = { shopId: member.shopId, status: 'paid', createdAt }
  if (member.role !== 'owner') match.operator = openid
  return match
}

function salesBreakdownRows(paymentRows, goodsRows) {
  const knownMethods = { wechat: true, alipay: true, cash: true, credit: true, gift: true }
  const paymentMap = Object.create(null)
  ;(paymentRows || []).forEach((row) => {
    const rawKey = String((row && row._id) || '')
    const key = Object.prototype.hasOwnProperty.call(knownMethods, rawKey) ? rawKey : 'other'
    if (!paymentMap[key]) paymentMap[key] = { key, amount: 0, count: 0 }
    paymentMap[key].amount += Math.max(0, Math.round(number(row && row.amount)))
    paymentMap[key].count += Math.max(0, Math.round(number(row && row.count)))
  })
  const pays = Object.keys(paymentMap).map((key) => paymentMap[key])
  const tops = (goodsRows || [])
    .map((row) => ({
      name: String((row && row.name) || '').trim().slice(0, 60),
      qty: Math.max(0, number(row && row.qty))
    }))
    .filter((row) => row.name && row.qty > 0)
    .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name))
    .slice(0, 5)
  return { pays, tops }
}

function mergeStats(options) {
  const paid = options.paid || []
  const unsettled = options.unsettled || []
  const voided = options.voided || []
  const receipts = options.receipts || []
  const receiptsComplete = options.receiptsComplete === true
  const members = options.members || []
  const currentOpenid = options.currentOpenid || ''
  const shopId = options.shopId || ''
  const map = {}
  const memberMap = {}

  members.forEach((member) => {
    const openid = String(member.openid || member._id || '')
    if (!openid) return
    memberMap[openid] = member
    map[openid] = {
      operator: openid,
      name: String(member.nick || '').trim().slice(0, 12) || '未命名成员',
      role: member.role === 'owner' ? 'owner' : 'staff',
      active: true,
      departed: false,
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
      voidCount: 0
    }
  })

  function rowFor(operator, snapshotName) {
    const key = String(operator || '')
    if (!map[key]) {
      const current = memberMap[key]
      map[key] = {
        operator: key,
        name:
          String((current && current.nick) || snapshotName || '').trim().slice(0, 12) ||
          (key ? '已离店收银员' : '历史订单/未知收银员'),
        role: current && current.role === 'owner' ? 'owner' : 'staff',
        active: !!current,
        departed: !!key && !current,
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
        voidCount: 0
      }
    } else if (snapshotName && !map[key].active) {
      map[key].name = String(snapshotName).trim().slice(0, 12) || map[key].name
    }
    return map[key]
  }

  paid.forEach((raw) => {
    const row = rowFor(raw._id, raw.operatorName)
    row.turnover += Math.max(0, Math.round(number(raw.turnover)))
    row.orderCount += Math.max(0, Math.round(number(raw.orderCount)))
    row.itemCount += Math.max(0, number(raw.itemCount))
    row.profit += Math.round(number(raw.profit))
    row.missingCost += Math.max(0, Math.round(number(raw.missingCost)))
  })
  unsettled.forEach((raw) => {
    const row = rowFor(raw._id, raw.operatorName)
    row.unsettledAmount += Math.max(0, Math.round(number(raw.amount)))
    row.unsettledCount += Math.max(0, Math.round(number(raw.count)))
  })
  voided.forEach((raw) => {
    const row = rowFor(raw._id, raw.operatorName)
    row.voidAmount += Math.max(0, Math.round(number(raw.amount)))
    row.voidCount += Math.max(0, Math.round(number(raw.count)))
  })
  if (receiptsComplete) {
    receipts.forEach((raw) => {
      const row = rowFor(raw._id, '')
      row.received += Math.round(number(raw.amount))
    })
  }

  const rows = Object.keys(map).map((key) => {
    const row = map[key]
    if (!receiptsComplete) row.received = null
    row.avg = row.orderCount ? Math.round(row.turnover / row.orderCount) : 0
    return {
      id: safeId(shopId, row.operator),
      name: row.name,
      role: row.role,
      active: row.active,
      departed: row.departed,
      isMe: !!row.operator && row.operator === currentOpenid,
      turnover: row.turnover,
      received: row.received,
      orderCount: row.orderCount,
      itemCount: row.itemCount,
      avg: row.avg,
      profit: row.profit,
      missingCost: row.missingCost,
      unsettledAmount: row.unsettledAmount,
      unsettledCount: row.unsettledCount,
      voidAmount: row.voidAmount,
      voidCount: row.voidCount
    }
  })
  const totalTurnover = rows.reduce((sum, row) => sum + row.turnover, 0)
  rows.forEach((row) => {
    row.share = totalTurnover ? Math.round((row.turnover / totalTurnover) * 100) : 0
  })
  rows.sort((a, b) => b.turnover - a.turnover || b.orderCount - a.orderCount || a.name.localeCompare(b.name))
  return {
    rows,
    totals: {
      turnover: totalTurnover,
      received: receiptsComplete ? rows.reduce((sum, row) => sum + row.received, 0) : null,
      receiptsComplete,
      orderCount: rows.reduce((sum, row) => sum + row.orderCount, 0),
      itemCount: rows.reduce((sum, row) => sum + row.itemCount, 0),
      profit: rows.reduce((sum, row) => sum + row.profit, 0),
      missingCost: rows.reduce((sum, row) => sum + row.missingCost, 0),
      unsettledAmount: rows.reduce((sum, row) => sum + row.unsettledAmount, 0)
    }
  }
}

module.exports = {
  DAY,
  MAX_RANGE,
  normalizeRange,
  aggregateRows,
  salesBreakdownMatch,
  salesBreakdownRows,
  mergeStats,
  safeId
}
