const money = require('../../core/money')
const calc = require('../../core/calc')

const MAX_PRICE = 999999 // 单件最高 9999.99 元，防止手滑按出天文数字
const MAX_QTY = 9999

function clampFen(v) {
  const n = Math.round(Number(v) || 0)
  if (n < 0) return 0
  if (n > MAX_PRICE) return MAX_PRICE
  return n
}

Component({
  options: {
    addGlobalClass: true
  },

  properties: {
    show: { type: Boolean, value: false },
    line: { type: Object, value: null }
  },

  data: {
    qtyText: '1',
    priceText: '',
    activeChip: 'none',
    percentText: '8',
    fixedText: '',
    previewText: '0.00'
  },

  observers: {
    'show, line': function (show, line) {
      if (show && line && line.key && line.key !== this._lastKey) {
        this._lastKey = line.key
        this.reset(line)
      }
      if (!show) {
        this._lastKey = ''
      }
    }
  },

  methods: {
    noop() {},

    reset(line) {
      this._line = line
      const qtyText = String(line.qty || 1)
      const priceText = money.toInput(line.price)

      let activeChip = 'none'
      let percentText = '8'
      let fixedText = ''

      if (line.discountType === 'percent') {
        const v = Math.round(Number(line.discountValue) || 0)
        if (v === 90) activeChip = 'p90'
        else if (v === 80) activeChip = 'p80'
        else if (v === 50) activeChip = 'p50'
        else {
          activeChip = 'custom'
          percentText = calc.percentText(v)
        }
      } else if (line.discountType === 'fixed_price') {
        activeChip = 'fixed'
        fixedText = money.toInput(line.discountValue)
      }

      this.setData({ qtyText, priceText, activeChip, percentText, fixedText }, () => {
        this.recompute()
      })
    },

    /** 当前输入对应的折扣类型与数值 */
    currentDiscount() {
      const chip = this.data.activeChip
      if (chip === 'p90') return { type: 'percent', value: 90 }
      if (chip === 'p80') return { type: 'percent', value: 80 }
      if (chip === 'p50') return { type: 'percent', value: 50 }
      if (chip === 'custom') {
        const p = parseFloat(this.data.percentText)
        if (!p || p <= 0 || p >= 10) return { type: 'none', value: 0 }
        return { type: 'percent', value: Math.round(p * 10) }
      }
      if (chip === 'fixed') {
        return { type: 'fixed_price', value: clampFen(money.toFen(this.data.fixedText)) }
      }
      return { type: 'none', value: 0 }
    },

    recompute() {
      const qty = Number(this.data.qtyText)
      const price = clampFen(money.toFen(this.data.priceText))
      const d = this.currentDiscount()

      const r = calc.calcLine({
        price,
        qty: Number.isInteger(qty) ? qty : 0,
        cost: this._line ? this._line.cost : null,
        discountType: d.type,
        discountValue: d.value
      })

      this.setData({ previewText: money.format(r.subtotal) })
    },

    onQtyInput(e) {
      this.setData({ qtyText: e.detail.value }, () => this.recompute())
    },

    onQtyMinus() {
      const q = Number(this.data.qtyText) || 1
      const next = Math.max(1, q - 1)
      this.setData({ qtyText: String(next) }, () => this.recompute())
    },

    onQtyPlus() {
      const q = Number(this.data.qtyText) || 0
      const next = Math.min(MAX_QTY, q + 1)
      this.setData({ qtyText: String(next) }, () => this.recompute())
    },

    onPriceInput(e) {
      this.setData({ priceText: e.detail.value }, () => this.recompute())
    },

    onPercentInput(e) {
      this.setData({ percentText: e.detail.value }, () => this.recompute())
    },

    onFixedInput(e) {
      this.setData({ fixedText: e.detail.value }, () => this.recompute())
    },

    onPickChip(e) {
      const chip = e.currentTarget.dataset.chip
      const next = { activeChip: chip }

      if (chip === 'custom' && (!this.data.percentText || this.data.percentText === '8')) {
        next.percentText = '8'
      }
      if (chip === 'fixed' && !this.data.fixedText) {
        next.fixedText = money.toInput(this._line ? this._line.price : 0)
      }

      this.setData(next, () => this.recompute())
    },

    onClose() {
      this.triggerEvent('close')
    },

    onRemove() {
      if (!this._line) return
      this.triggerEvent('remove', { key: this._line.key })
    },

    onConfirm() {
      if (!this._line) return
      const qty = Number(this.data.qtyText)
      const d = this.currentDiscount()

      if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_QTY) {
        wx.showToast({ title: '数量需为 1–' + MAX_QTY + ' 的整数', icon: 'none' })
        return
      }

      this.triggerEvent('confirm', {
        key: this._line.key,
        qty,
        price: clampFen(money.toFen(this.data.priceText)),
        discountType: d.type,
        discountValue: d.value
      })
    }
  }
})
