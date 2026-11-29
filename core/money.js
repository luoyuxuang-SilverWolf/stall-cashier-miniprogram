// 金额工具：内部一律使用「分」为单位的整数，只在展示层转成元

/**
 * 元 -> 分
 * 支持 number / string，非法输入返回 0
 */
function toFen(value) {
  if (value === null || value === undefined || value === '') return 0
  if (typeof value === 'number') {
    if (!isFinite(value)) return 0
    return Math.round(value * 100)
  }
  const s = String(value).replace(/[^\d.]/g, '')
  if (!s || s === '.') return 0
  const n = parseFloat(s)
  if (isNaN(n)) return 0
  return Math.round(n * 100)
}

/** 严格解析金额输入；业务表单用它校验，避免非法字符被 toFen 静默吞掉。 */
function parseInput(value, options) {
  const opt = options || {}
  const raw = String(value === null || value === undefined ? '' : value).trim()
  if (!raw) return { ok: !!opt.allowEmpty, empty: true, value: 0 }
  if (!/^\d+(\.\d{0,2})?$/.test(raw)) return { ok: false, empty: false, value: 0 }
  const fen = Math.round(Number(raw) * 100)
  const maxFen = opt.maxFen === undefined ? Number.MAX_SAFE_INTEGER : Number(opt.maxFen)
  if (!Number.isSafeInteger(fen) || fen < 0 || fen > maxFen) {
    return { ok: false, empty: false, value: 0 }
  }
  return { ok: true, empty: false, value: fen }
}

/**
 * 分 -> 输入框展示（去掉多余的 0）
 * 500 -> "5"，550 -> "5.5"，505 -> "5.05"
 */
function toInput(fen) {
  const n = Math.round(Number(fen) || 0)
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  const y = Math.floor(abs / 100)
  const c = abs % 100
  if (c === 0) return sign + y
  if (c % 10 === 0) return sign + y + '.' + c / 10
  return sign + y + '.' + (c < 10 ? '0' + c : c)
}

/**
 * 分 -> 固定两位展示
 * 500 -> "5.00"，550 -> "5.50"
 */
function format(fen) {
  const n = Math.round(Number(fen) || 0)
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  const y = Math.floor(abs / 100)
  const c = abs % 100
  return sign + y + '.' + (c < 10 ? '0' + c : c)
}

/** 分 -> 元（number，仅用于需要参与浮点展示的场景） */
function toYuan(fen) {
  return Math.round(Number(fen) || 0) / 100
}

module.exports = {
  toFen,
  parseInput,
  toInput,
  format,
  toYuan
}
