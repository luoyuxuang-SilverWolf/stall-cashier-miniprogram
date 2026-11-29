// 选品采购草稿。仅使用小程序本机存储；不参与商品、库存或云端同步。
const storage = require('./storage')

const KEY = 'procurement_v1'
const VERSION = 1
const MAX_CANDIDATES = 200
const MAX_QUOTES = 12
const MAX_FEN = 1000000000

function fail(message) {
  throw new Error(message)
}

function string(value, max, label, required) {
  const result = String(value == null ? '' : value).trim()
  if ((required && !result) || result.length > max) fail(label + '格式不正确')
  return result
}

function integer(value, min, max, label, optional) {
  if (optional && (value === null || value === undefined || value === '')) return null
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < min || n > max) fail(label + '格式不正确')
  return n
}

function id() {
  return 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
}

function quote(input, fallbackId) {
  const source = input || {}
  return {
    id: string(source.id || fallbackId || id(), 40, '报价编号', true),
    supplier: string(source.supplier, 40, '供应商', true),
    unitPrice: integer(source.unitPrice, 1, MAX_FEN, '采购单价'),
    minQty: integer(source.minQty, 1, 1000000, '起订量'),
    freight: integer(source.freight, 0, MAX_FEN, '运费'),
    packingPerUnit: integer(source.packingPerUnit, 0, MAX_FEN, '单件包装费'),
    otherTotal: integer(source.otherTotal, 0, MAX_FEN, '其他总费用'),
    discountTotal: integer(source.discountTotal == null ? 0 : source.discountTotal, 0, MAX_FEN, '整批优惠'),
    lossPercent: integer(source.lossPercent, 0, 99, '损耗率'),
    quotedOn: string(source.quotedOn, 20, '报价日期', false),
    note: string(source.note, 120, '报价备注', false)
  }
}

function candidate(input, fallbackId) {
  const source = input || {}
  if (source.quotes !== undefined && !Array.isArray(source.quotes)) fail('报价列表格式不正确')
  const quotes = Array.isArray(source.quotes) ? source.quotes : []
  if (quotes.length > MAX_QUOTES) fail('每个候选品最多保存 12 份报价')
  const normalizedQuotes = quotes.map((item) => quote(item))
  if (new Set(normalizedQuotes.map((item) => item.id)).size !== normalizedQuotes.length) {
    fail('报价编号重复')
  }
  const status = source.status || 'candidate'
  if (!['candidate', 'selected', 'rejected'].includes(status)) fail('选品状态无效')
  return {
    id: string(source.id || fallbackId || id(), 40, '候选品编号', true),
    name: string(source.name, 40, '商品名称', true),
    spec: string(source.spec, 60, '规格', false),
    category: string(source.category, 30, '分类', false),
    targetPrice: integer(source.targetPrice, 0, MAX_FEN, '目标售价', true),
    forecastQty: integer(source.forecastQty, 1, 1000000, '预计销量', true),
    status,
    decision: string(source.decision, 200, '取舍原因', false),
    quotes: normalizedQuotes,
    createdAt: integer(source.createdAt || Date.now(), 1, Number.MAX_SAFE_INTEGER, '创建时间'),
    updatedAt: integer(source.updatedAt || Date.now(), 1, Number.MAX_SAFE_INTEGER, '更新时间')
  }
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== VERSION || !Array.isArray(raw.candidates)) {
    fail('采购备份格式或版本无法识别')
  }
  if (raw.candidates.length > MAX_CANDIDATES) fail('候选品最多保存 200 个')
  const candidates = raw.candidates.map((item) => candidate(item))
  if (new Set(candidates.map((item) => item.id)).size !== candidates.length) fail('候选品编号重复')
  return { schemaVersion: VERSION, candidates }
}

function empty() {
  return { schemaVersion: VERSION, candidates: [] }
}

function load() {
  let raw
  try { raw = storage.getStrict(KEY, null) }
  catch (error) { fail('本机采购草稿读取失败，请重试；资料未被覆盖') }
  if (!raw) return empty()
  return normalize(raw)
}

function save(data) {
  const next = normalize(data)
  if (!storage.set(KEY, next)) fail('本机空间不足，采购资料未保存')
  return next
}

function clear() {
  try { storage.removeStrict(KEY) }
  catch (error) { fail('本机采购草稿未能清空，请重试') }
  try {
    if (storage.getStrict(KEY, null) !== null) fail('本机采购草稿未能清空，请重试')
  } catch (error) { fail('本机采购草稿未能清空，请重试') }
}

function upsertCandidate(input) {
  const data = load()
  const index = data.candidates.findIndex((item) => item.id === input.id)
  if (index < 0 && data.candidates.length >= MAX_CANDIDATES) fail('候选品最多保存 200 个')
  const previous = index >= 0 ? data.candidates[index] : null
  const next = candidate(Object.assign({}, previous || {}, input, {
    quotes: previous ? previous.quotes : [],
    createdAt: previous ? previous.createdAt : Date.now(),
    updatedAt: Date.now()
  }), previous && previous.id)
  if (index >= 0) data.candidates[index] = next
  else data.candidates.unshift(next)
  save(data)
  return next
}

function upsertQuote(candidateId, input) {
  const data = load()
  const target = data.candidates.find((item) => item.id === candidateId)
  if (!target) fail('候选品不存在')
  const index = target.quotes.findIndex((item) => item.id === input.id)
  if (index < 0 && target.quotes.length >= MAX_QUOTES) fail('每个候选品最多保存 12 份报价')
  const next = quote(input, index >= 0 ? target.quotes[index].id : null)
  const assessment = calculate(target, next)
  if (!assessment.valid) fail(assessment.reason)
  if (index >= 0) target.quotes[index] = next
  else target.quotes.push(next)
  target.updatedAt = Date.now()
  save(data)
  return next
}

function removeCandidate(candidateId) {
  const data = load()
  const next = data.candidates.filter((item) => item.id !== candidateId)
  if (next.length === data.candidates.length) fail('候选品不存在')
  data.candidates = next
  save(data)
}

function removeQuote(candidateId, quoteId) {
  const data = load()
  const target = data.candidates.find((item) => item.id === candidateId)
  if (!target) fail('候选品不存在')
  const next = target.quotes.filter((item) => item.id !== quoteId)
  if (next.length === target.quotes.length) fail('报价不存在')
  target.quotes = next
  target.updatedAt = Date.now()
  save(data)
}

function calculate(item, offer) {
  if (!Number.isSafeInteger(offer.lossPercent) || offer.lossPercent < 0 || offer.lossPercent > 99) {
    return { valid: false, reason: '报价数量或损耗率无效' }
  }
  const requiredQty = Math.ceil((item.forecastQty || 1) * 100 / (100 - offer.lossPercent))
  const quantity = Math.max(requiredQty, offer.minQty)
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    return { valid: false, reason: '报价数量或损耗率无效' }
  }
  const usableQty = Math.floor(quantity * (100 - offer.lossPercent) / 100)
  const gross = quantity * (offer.unitPrice + offer.packingPerUnit) + offer.freight + offer.otherTotal
  const discount = offer.discountTotal == null ? 0 : offer.discountTotal
  if (!Number.isSafeInteger(discount) || discount < 0 || discount > gross) {
    return { valid: false, reason: '整批优惠不能超过采购总费用' }
  }
  const total = gross - discount
  if (!Number.isSafeInteger(total) || total > MAX_FEN * 100) {
    return { valid: false, reason: '测算金额过大，请降低预计销量或报价' }
  }
  if (!usableQty) return { valid: false, reason: '预计损耗后无可售商品' }
  const unitCost = Math.ceil(total / usableQty)
  const unitProfit = item.targetPrice === null ? null : item.targetPrice - unitCost
  const margin = item.targetPrice === null || item.targetPrice === 0
    ? null : Math.round(unitProfit * 10000 / item.targetPrice) / 100
  const salesQty = item.forecastQty === null ? null : Math.min(item.forecastQty, usableQty)
  const allocatedCost = salesQty === null ? null : Math.round(total * salesQty / usableQty)
  return {
    valid: true,
    quantity,
    usableQty,
    total,
    unitCost,
    unitProfit,
    margin,
    salesQty,
    forecastProfit: salesQty === null || item.targetPrice === null
      ? null : item.targetPrice * salesQty - allocatedCost,
    unsoldQty: salesQty === null ? null : usableQty - salesQty,
    unsoldCapital: salesQty === null ? null : total - allocatedCost
  }
}

function bestQuote(item) {
  const offers = item.quotes.map((offer) => ({ offer, result: calculate(item, offer) }))
    .filter((entry) => entry.result.valid)
  offers.sort((a, b) => a.result.unitCost - b.result.unitCost || a.result.total - b.result.total)
  return offers[0] || null
}

function exportText() {
  return JSON.stringify(Object.assign({ kind: 'stall-procurement-backup', exportedAt: Date.now() }, load()), null, 2)
}

function inspectImportText(text) {
  if (typeof text !== 'string' || text.length > 1500000) fail('备份文件过大或格式不正确')
  let parsed
  try { parsed = JSON.parse(text) } catch (error) { fail('备份文件不是有效 JSON') }
  if (parsed.kind !== 'stall-procurement-backup') fail('请选择采购管理导出的备份文件')
  return normalize(parsed)
}

function importText(text) {
  return save(inspectImportText(text))
}

module.exports = {
  VERSION, load, save, clear, upsertCandidate, upsertQuote, removeCandidate, removeQuote,
  calculate, bestQuote, exportText, inspectImportText, importText
}
