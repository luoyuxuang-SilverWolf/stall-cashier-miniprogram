const store = require('../../core/store')
const calc = require('../../core/calc')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const sync = require('../../core/sync')
const paymentQr = require('../../core/payment-qr')
const appVersion = require('../../core/app-version')
const diagnosticLog = require('../../core/diagnostic-log')

const RESERVATION_PROTOCOL_VERSION = 3

const ROUND_OPTIONS = [
  { key: 'none', name: '不抹零' },
  { key: 'round_jiao', name: '抹到角' },
  { key: 'floor_yuan', name: '抹零到元' },
  { key: 'round_yuan', name: '四舍五入' },
  { key: 'ceil_yuan', name: '进位到元' }
]

const PAY_OPTIONS = [
  { key: 'wechat', name: '微信' },
  { key: 'alipay', name: '支付宝' },
  { key: 'cash', name: '现金' },
  { key: 'credit', name: '赊账' },
  { key: 'gift', name: '赠送' }
]

function chipOf(type, value) {
  if (!type || type === 'none') return 'none'
  if (type === 'percent' && value === 90) return 'p90'
  if (type === 'percent' && value === 80) return 'p80'
  if (type === 'percent' && value === 70) return 'p70'
  if (type === 'percent') return 'custom'
  if (type === 'manual') return 'manual'
  return 'none'
}

Page({
  data: {
    items: [],
    itemCount: 0,
    originalText: '0.00',
    itemDiscountText: '0.00',
    itemDiscountFen: 0,
    subtotalText: '0.00',
    orderDiscountText: '0.00',
    orderDiscountType: 'none',
    orderDiscountValue: 0,
    discountChip: 'none',
    roundOptions: ROUND_OPTIONS,
    roundOffRule: 'none',
    roundOffText: '0.00',
    roundOffFen: 0,
    receivableText: '0.00',
    payOptions: PAY_OPTIONS,
    payMethod: 'wechat',
    isCash: false,
    paidText: '',
    creditName: '',
    creditPhone: '',
    debtors: [],
    changeText: '',
    changeNegative: false,
    quickAmounts: [],
    detailShow: false,
    profitShow: false,
    profitText: '—',
    costText: '—',
    missingCost: false,
    popupShow: false,
    popupType: 'percent',
    popupTitle: '',
    popupInput: '',
    popupCompact: false,
    popupSuffix: '',
    qrShow: false,
    qrSrc: '',
    hasQr: false,
    holdActive: false,
    checkoutStage: 'idle',
    submitting: false
  },

  onLoad() {
    this.lines = []
    this._pageAlive = true
    this._checkoutGeneration = 0
    this._holdActive = false
    this._holdTimer = null
    this._attemptId = ''
    this._holdToken = ''
    this._displayPermit = ''
    this._holdRequestHash = ''
    this._activateRetryCount = 0
    this._finalizeRetryCount = 0
    this._cancelingHold = false
    this._leavingAfterSuccess = false
    this._resumeHoldOnShow = false
    this.setData({
      profitShow: !!store.getState().shop.settings.checkoutProfitExpanded
    })
    this.reload()
  },

  onShow() {
    this.reload()
    if (this._resumeHoldOnShow && this._holdActive && this._clientOrderId && this.lines.length) {
      this._resumeHoldOnShow = false
      this._activateRetryCount = 0
      // 回到前台后重新向云端核实库存锁；核实前二维码保持隐藏。
      this.activateQrHold(this._checkoutGeneration, true)
    }
  },

  onHide() {
    if (this._leavingAfterSuccess || !this._clientOrderId) return
    if (this.data.checkoutStage === 'finalizing') return
    if (this._holdActive) {
      this.nextCheckoutGeneration()
      this.clearHoldTimer()
      this._resumeHoldOnShow = true
      this.setCheckoutStage('verifying', { submitting: true, holdActive: true })
      return
    }
    this.cancelQrHold({ silent: true })
  },

  onUnload() {
    this._pageAlive = false
    this._checkoutGeneration = (this._checkoutGeneration || 0) + 1
    this.clearHoldTimer()
    // 已亮码的订单可能已被顾客扫码；页面销毁时保留云端锁直到到期，不能误释放给下一位顾客。
    if (
      this._cancelingHold ||
      this._leavingAfterSuccess ||
      this.data.checkoutStage === 'finalizing' ||
      this._holdActive ||
      !this._clientOrderId
    ) return
    cloud
      .call('checkout', {
        action: 'cancelHold',
        clientOrderId: this._clientOrderId,
        reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
        attemptId: this._attemptId || ''
      })
      .catch(() => null)
  },

  setCheckoutStage(stage, extra) {
    if (store.getMode() === 'team' && stage !== this.data.checkoutStage) {
      diagnosticLog.record('checkout_stage', {
        stage,
        orderId: this._clientOrderId || ''
      })
    }
    const patch = Object.assign(
      {
        checkoutStage: stage,
        qrShow: stage === 'qr_visible'
      },
      extra || {}
    )
    this.setData(patch)
  },

  nextCheckoutGeneration() {
    this._checkoutGeneration = (this._checkoutGeneration || 0) + 1
    return this._checkoutGeneration
  },

  isCurrentCheckout(generation) {
    return this._pageAlive !== false && generation === this._checkoutGeneration
  },

  reload() {
    const s = store.getState()
    // 成本按当前加权平均重算，避免购物车里的旧快照
    this.lines = s.cart.items.map((it) => {
      const g = store.findGoods(it.goodsId)
      return Object.assign({}, it, {
        cost: g ? store.unitCostOf(g) : it.cost
      })
    })

    if (!this.lines.length) {
      wx.showToast({ title: '购物车是空的', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 500)
      return
    }
    this.apply()
  },

  discountState() {
    const t = this.data.orderDiscountType
    if (t === 'percent' || t === 'deduct' || t === 'manual') {
      return { type: t, value: this.data.orderDiscountValue }
    }
    return { type: 'none', value: 0 }
  },

  apply() {
    const d = this.discountState()
    const isCash = this.data.payMethod === 'cash'
    const paidFen =
      isCash && String(this.data.paidText).trim() !== ''
        ? money.toFen(this.data.paidText)
        : null

    const r = calc.calcOrder({
      items: this.lines,
      orderDiscountType: d.type,
      orderDiscountValue: d.value,
      roundOffRule: this.data.roundOffRule,
      roundOffValue: 0,
      paidAmount: paidFen
    })

    this.lastResult = r

    const items = r.items.map((it) => ({
      key: it.key,
      name: it.name,
      qty: it.qty,
      unit: it.unit,
      priceText: money.format(it.price),
      amountText: money.format(it.paid),
      discountLabel: calc.discountLabel(it.discountType, it.discountValue)
    }))

    // 现金找零快捷面额：刚好 + 向上取整到 10 / 50 / 100 元
    const quick = []
    const base = r.receivable
    if (base > 0) {
      quick.push({ fen: base, text: '刚好' })
      const units = [1000, 5000, 10000]
      for (let i = 0; i < units.length; i++) {
        const v = Math.ceil(base / units[i]) * units[i]
        let dup = false
        for (let j = 0; j < quick.length; j++) {
          if (quick[j].fen === v) dup = true
        }
        if (v > base && !dup) quick.push({ fen: v, text: money.toInput(v) })
      }
    }

    const s = store.getState()
    const useLocalQr =
      store.getMode() === 'team' && s.shop.settings.syncOwnerPaymentQr === false
    const qrSettings = useLocalQr ? paymentQr.get() : s.shop.settings
    const qr =
      this.data.payMethod === 'alipay'
        ? useLocalQr
          ? qrSettings.alipay
          : qrSettings.payQrAlipay
        : this.data.payMethod === 'wechat'
        ? useLocalQr
          ? qrSettings.wechat
          : qrSettings.payQrWechat
        : ''

    const change = r.change

    this.setData({
      items,
      itemCount: r.itemCount,
      originalText: money.format(r.originalAmount),
      itemDiscountText: money.format(r.itemDiscount),
      itemDiscountFen: r.itemDiscount,
      subtotalText: money.format(r.subtotal),
      orderDiscountText: money.format(r.orderDiscount),
      discountChip: chipOf(d.type, d.value),
      receivableText: money.format(r.receivable),
      roundOffFen: r.roundOff,
      roundOffText: money.format(Math.abs(r.roundOff)),
      changeText: change === null ? '' : money.format(Math.abs(change)),
      changeNegative: change !== null && change < 0,
      quickAmounts: quick,
      profitText: r.profit === null ? '—' : money.format(r.profit),
      costText: r.cost === null ? '—' : money.format(r.cost),
      missingCost: r.missingCost,
      hasQr: !!qr,
      qrMethod: this.data.payMethod === 'wechat' || this.data.payMethod === 'alipay',
      qrSrc: qr || ''
    })
  },

  /* ---------------------------- 整单优惠 ---------------------------- */

  onPickDiscount(e) {
    const chip = e.currentTarget.dataset.chip

    if (chip === 'custom') {
      const cur =
        this.data.orderDiscountType === 'percent'
          ? calc.percentText(this.data.orderDiscountValue)
          : '8.5'
      this.setData({
        popupShow: true,
        popupType: 'percent',
        popupTitle: '自定义折扣',
        popupInput: cur,
        popupCompact: cur.length > 7,
        popupSuffix: '折'
      })
      return
    }

    if (chip === 'manual') {
      const cur = this.lastResult ? money.toInput(this.lastResult.subtotal) : ''
      this.setData({
        popupShow: true,
        popupType: 'manual',
        popupTitle: '把总价改为',
        popupInput: cur,
        popupCompact: cur.length > 7,
        popupSuffix: '元'
      })
      return
    }

    const map = {
      none: { type: 'none', value: 0 },
      p90: { type: 'percent', value: 90 },
      p80: { type: 'percent', value: 80 },
      p70: { type: 'percent', value: 70 }
    }
    const pick = map[chip]
    if (!pick) return

    this.setData(
      { orderDiscountType: pick.type, orderDiscountValue: pick.value },
      () => this.apply()
    )
  },

  onPopupInput(e) {
    const value = e.detail.value
    this.setData({ popupInput: value, popupCompact: String(value).length > 7 })
  },

  onPopupClose() {
    this.setData({ popupShow: false })
  },

  onPopupConfirm() {
    const val = String(this.data.popupInput).trim()
    let next = {}

    if (this.data.popupType === 'percent') {
      let p = parseFloat(val)
      if (isNaN(p) || p <= 0) p = 10
      if (p > 10) p = 10
      next = { orderDiscountType: 'percent', orderDiscountValue: Math.round(p * 10) }
    } else {
      const fen = money.toFen(val)
      const sub = this.lastResult ? this.lastResult.subtotal : 0
      next = {
        orderDiscountType: 'manual',
        orderDiscountValue: Math.min(Math.max(0, fen), sub)
      }
    }

    next.popupShow = false
    this.setData(next, () => this.apply())
  },

  /* ---------------------------- 抹零 ---------------------------- */

  onPickRound(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ roundOffRule: key }, () => this.apply())
  },

  /* ---------------------------- 支付 ---------------------------- */

  onPickPay(e) {
    const key = e.currentTarget.dataset.key
    const next = { payMethod: key, isCash: key === 'cash' }
    if (key !== 'cash') next.paidText = ''

    if (key === 'gift' && this.data.payMethod !== 'gift') {
      this._beforeGift = {
        type: this.data.orderDiscountType,
        value: this.data.orderDiscountValue,
        round: this.data.roundOffRule
      }
      next.orderDiscountType = 'manual'
      next.orderDiscountValue = 0
      next.roundOffRule = 'none'
    } else if (this.data.payMethod === 'gift' && key !== 'gift' && this._beforeGift) {
      next.orderDiscountType = this._beforeGift.type
      next.orderDiscountValue = this._beforeGift.value
      next.roundOffRule = this._beforeGift.round
      this._beforeGift = null
    }

    if (key === 'credit') {
      this._creditName = this.data.creditName
      this._creditPhone = this.data.creditPhone
      next.debtors = store.debtors(8)
    }

    this.setData(next, () => this.apply())
  },

  /* ---------------------------- 赊账信息 ---------------------------- */

  onCreditName(e) {
    this._creditName = e.detail.value
  },

  onCreditPhone(e) {
    this._creditPhone = e.detail.value
  },

  pickDebtor(e) {
    const d = this.data.debtors[Number(e.currentTarget.dataset.index)]
    if (!d) return
    this._creditName = d.name
    this._creditPhone = d.phone
    this.setData({ creditName: d.name, creditPhone: d.phone })
  },

  creditValues() {
    const rawName = this._creditName === undefined ? this.data.creditName : this._creditName
    const rawPhone = this._creditPhone === undefined ? this.data.creditPhone : this._creditPhone
    return {
      name: String(rawName || '').trim(),
      phone: String(rawPhone || '').replace(/\D/g, '')
    }
  },

  onPaidInput(e) {
    this.setData({ paidText: e.detail.value }, () => this.apply())
  },

  onQuickCash(e) {
    const fen = Number(e.currentTarget.dataset.fen)
    this.setData({ paidText: money.toInput(fen) }, () => this.apply())
  },

  /* ---------------------------- 收款码 ---------------------------- */

  isQrMethod() {
    return this.data.payMethod === 'wechat' || this.data.payMethod === 'alipay'
  },

  qrName() {
    return this.data.payMethod === 'alipay' ? '支付宝' : '微信'
  },

  onQrCancel() {
    if (store.getMode() === 'team' && this._holdActive) {
      this.cancelQrHold()
      return
    }
    this.setCheckoutStage('idle')
  },

  onQrPaid() {
    if (store.getMode() === 'team' && this._holdActive) {
      this.finalizeQrHold()
      return
    }
    this.setCheckoutStage('finalizing')
    this.commit()
  },

  noop() {},

  /* ---------------------------- 明细 ---------------------------- */

  toggleDetail() {
    this.setData({ detailShow: !this.data.detailShow })
  },

  toggleProfit() {
    this.setData({ profitShow: !this.data.profitShow })
  },

  /* ---------------------------- 确认收款 ---------------------------- */

  onConfirm() {
    if (this.data.submitting || !this.lastResult) return

    const r = this.lastResult
    const isCash = this.data.payMethod === 'cash'
    if (
      isCash &&
      String(this.data.paidText).trim() !== '' &&
      !money.parseInput(this.data.paidText, { maxFen: 99999999 }).ok
    ) {
      wx.showToast({ title: '实收金额格式不正确', icon: 'none' })
      return
    }

    if (this.data.payMethod === 'credit') {
      const c = this.creditValues()
      if (!c.name) {
        wx.showToast({ title: '赊账要填姓名', icon: 'none' })
        return
      }
      if (c.phone && c.phone.length !== 11) {
        wx.showToast({ title: '手机号要 11 位', icon: 'none' })
        return
      }
    }

    if (isCash && String(this.data.paidText).trim() !== '' && r.change !== null && r.change < 0) {
      wx.showToast({ title: '实收少于应收，请检查', icon: 'none' })
      return
    }

    // 微信 / 支付宝：必须先亮收款码，顾客付完再点「顾客已付款」，这时才记账
    if (this.isQrMethod()) {
      if (this.data.qrSrc) {
        if (store.getMode() === 'team') this.reserveQrHold()
        else this.setCheckoutStage('qr_visible', { holdActive: false })
        return
      }

      if (store.getMode() === 'team') {
        wx.showModal({
          title: '还没配置收款码',
          content: '多人版微信和支付宝收款必须先配置收款码并锁定库存。请配置收款码或改用其他收款方式。',
          confirmText: '我知道了',
          showCancel: false
        })
        return
      }

      const self = this
      wx.showModal({
        title: '还没上传收款码',
        content:
          '上传' + this.qrName() + '收款码后，确认收款时会自动亮码给顾客扫。现在要继续完成这笔吗？',
        confirmText: '继续',
        cancelText: '去上传',
        success(res) {
          if (res.confirm) self.commit()
          else wx.navigateTo({ url: '/pages/settings/index' })
        }
      })
      return
    }

    this.commit()
  },

  /** 落单入口：单人版本地算，多人版走云端事务 */
  commit() {
    if (this.data.submitting) return
    if (store.getMode() === 'team') return this.commitToCloud()
    return this.commitLocal()
  },

  /* ---------------------------- 单人版：本地落单 ---------------------------- */

  commitLocal() {
    const isCash = this.data.payMethod === 'cash'
    const d = this.discountState()
    const credit =
      this.data.payMethod === 'credit' ? this.creditValues() : { name: '', phone: '' }

    this.setData({ submitting: true })

    const res = store.createOrder({
      orderDiscountType: d.type,
      orderDiscountValue: d.value,
      roundOffRule: this.data.roundOffRule,
      roundOffValue: 0,
      paidAmount:
        isCash && String(this.data.paidText).trim() !== ''
          ? money.toFen(this.data.paidText)
          : null,
      payMethod: this.data.payMethod,
      creditName: credit.name,
      creditPhone: credit.phone
    })

    if (!res.ok) {
      this.setData({ submitting: false })
      wx.showModal({ title: '不能结算', content: res.message, showCancel: false })
      return
    }

    store.flush()
    wx.redirectTo({ url: '/pages/success/index?id=' + res.order.id })
  },

  /* ---------------------------- 多人版：云端事务 ---------------------------- */

  ensureClientOrderId() {
    if (!this._clientOrderId) {
      this._clientOrderId =
        'o_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    }
    return this._clientOrderId
  },

  ensureAttemptId() {
    if (!this._attemptId) {
      this._attemptId =
        'a_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
    }
    return this._attemptId
  },

  buildOrderNo(id) {
    const d = new Date()
    const p = (n) => (n < 10 ? '0' + n : '' + n)
    return (
      '' +
      d.getFullYear() +
      p(d.getMonth() + 1) +
      p(d.getDate()) +
      '-' +
      String(id).slice(-6).toUpperCase()
    )
  },

  withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise((resolve, reject) => {
        setTimeout(() => {
          const e = new Error('网络超时')
          e.code = 'TIMEOUT'
          reject(e)
        }, ms)
      })
    ])
  },

  cloudOrderPayload(action) {
    const r = this.lastResult
    const d = this.discountState()
    const isCash = this.data.payMethod === 'cash'
    const credit =
      this.data.payMethod === 'credit' ? this.creditValues() : { name: '', phone: '' }
    const clientOrderId = this.ensureClientOrderId()
    const paid =
      isCash && String(this.data.paidText).trim() !== '' ? money.toFen(this.data.paidText) : null
    const payload = {
      clientOrderId,
      reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
      attemptId: this.ensureAttemptId(),
      orderNo: this.buildOrderNo(clientOrderId),
      items: r.items.map((it) => ({
        goodsId: it.goodsId,
        name: it.name,
        unit: it.unit,
        qty: it.qty,
        price: it.price,
        discountType: it.discountType,
        discountValue: it.discountValue,
        lineOriginal: it.original,
        lineSubtotal: it.subtotal,
        lineDiscount: it.lineDiscount,
        linePaid: it.paid
      })),
      orderDiscountType: d.type,
      orderDiscountValue: d.value,
      roundOffRule: this.data.roundOffRule,
      originalAmount: r.originalAmount,
      itemDiscount: r.itemDiscount,
      orderDiscount: r.orderDiscount,
      roundOff: r.roundOff,
      receivable: r.receivable,
      paidAmount: paid === null ? r.receivable : paid,
      changeAmount: r.change,
      payMethod: this.data.payMethod,
      creditName: credit.name,
      creditPhone: credit.phone
    }
    if (action) payload.action = action
    return payload
  },

  finishCloudOrder(data) {
    this.nextCheckoutGeneration()
    this.clearHoldTimer()
    this._holdActive = false
    this._holdToken = ''
    this._displayPermit = ''
    this._holdRequestHash = ''
    this._leavingAfterSuccess = true
    this.setCheckoutStage('closed', { holdActive: false, submitting: false })
    store.clearCart()
    store.ingestOrder(toLocalOrder(data))
    store.flush()
    if (sync.ready()) sync.pullOnce()
    wx.redirectTo({ url: '/pages/success/index?id=' + data.id })
  },

  validateHoldPayload(data, activated, requestStartedAt) {
    if (!data || typeof data !== 'object') return '云端没有返回库存锁'
    const id = String(data.clientOrderId || data.id || '')
    if (id !== String(this._clientOrderId || '')) return '库存锁订单号不一致'
    if (data.status !== 'pending_payment') return '订单不是待付款状态'
    if (Number(data.reservationProtocolVersion) < RESERVATION_PROTOCOL_VERSION) {
      return '云端库存锁协议版本过低'
    }
    if (String(data.attemptId || '') !== String(this._attemptId || '')) {
      return '亮码尝试号不一致'
    }
    if (!data.requestHash || !data.holdToken) return '库存锁凭证不完整'
    if (requestStartedAt && !(Number.isFinite(Number(data.serverTime)) && Number(data.serverTime) > 0)) {
      return '云端时间缺失'
    }
    const serverNow = data.serverTime
      ? Number(data.serverTime)
      : Date.now() - Number(this._serverClockOffset || 0)
    if (!(Number(data.holdExpiresAt) > serverNow)) return '库存锁已经过期'
    if (
      requestStartedAt &&
      !(Number(requestStartedAt) + Number(data.holdExpiresAt) - serverNow - 1000 > Date.now())
    ) return '库存锁已经过期'
    if (activated && (!data.displayPermit || !data.activatedAt)) return '缺少亮码许可'

    const expected = {}
    ;((this.lastResult && this.lastResult.items) || []).forEach((item) => {
      expected[item.goodsId] = (expected[item.goodsId] || 0) + Number(item.qty || 0)
    })
    const actual = {}
    ;(data.items || []).forEach((item) => {
      actual[item.goodsId] = (actual[item.goodsId] || 0) + Number(item.qty || 0)
    })
    const keys = Object.keys(expected)
    if (
      keys.length !== Object.keys(actual).length ||
      keys.some((goodsId) => expected[goodsId] !== actual[goodsId])
    ) {
      return '库存锁商品或数量与购物车不一致'
    }
    return ''
  },

  acceptHoldPayload(data, requestStartedAt) {
    const message = this.validateHoldPayload(data, false, requestStartedAt)
    if (message) {
      const error = new Error(message)
      error.code = 'HOLD_CONFLICT'
      throw error
    }
    this._holdRequestHash = data.requestHash
    this._holdToken = data.holdToken
    if (data.serverTime) this._serverClockOffset = Date.now() - Number(data.serverTime)
  },

  holdStatusPayload() {
    return {
      action: 'holdStatus',
      clientOrderId: this._clientOrderId,
      attemptId: this._attemptId || '',
      reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION
    }
  },

  reserveQrHold() {
    if (this.data.submitting || !this.lastResult) return
    this.ensureClientOrderId()
    this.ensureAttemptId()
    this._activateRetryCount = 0
    this._finalizeRetryCount = 0
    const generation = this.nextCheckoutGeneration()
    const self = this
    this.setCheckoutStage('reserving', { submitting: true, holdActive: false })
    const requestStartedAt = Date.now()
    this.withTimeout(cloud.call('checkout', this.cloudOrderPayload('reserve')), 8000)
      .then((data) => {
        if (!self.isCurrentCheckout(generation)) return
        self.acceptHoldPayload(data, requestStartedAt)
        self.activateQrHold(generation)
      })
      .catch((error) => {
        if (!self.isCurrentCheckout(generation)) return
        if (error && error.code === 'TIMEOUT') {
          self.recoverReserveTimeout(generation, 0)
          return
        }
        self.failHoldAttempt(error, generation, () => self.reserveQrHold())
      })
  },

  recoverReserveTimeout(generation, pass) {
    if (!this.isCurrentCheckout(generation)) return
    const self = this
    this.setCheckoutStage('verifying', { submitting: true })
    const requestStartedAt = Date.now()
    this.withTimeout(cloud.call('checkout', this.holdStatusPayload()), 5000)
      .then((data) => {
        if (!self.isCurrentCheckout(generation)) return
        if (data && data.status === 'paid') {
          self.finishCloudOrder(data)
          return
        }
        if (data && data.status === 'pending_payment') {
          self.acceptHoldPayload(data, requestStartedAt)
          self.activateQrHold(generation)
          return
        }
        if (data && data.status === 'missing' && pass < 1) {
          setTimeout(() => self.recoverReserveTimeout(generation, pass + 1), 450)
          return
        }
        const error = new Error(
          data && data.status === 'expired' ? '库存锁定已经过期' : '网络超时，未确认库存锁'
        )
        error.code = data && data.status === 'expired' ? 'HOLD_EXPIRED' : 'TIMEOUT'
        self.failHoldAttempt(error, generation, () => self.reserveQrHold())
      })
      .catch((error) => {
        if (!self.isCurrentCheckout(generation)) return
        self.failHoldAttempt(error, generation, () => self.reserveQrHold())
      })
  },

  activateQrHold(generation, resuming) {
    if (!this.isCurrentCheckout(generation)) return
    const self = this
    this.setCheckoutStage('verifying', { submitting: true })
    const requestStartedAt = Date.now()
    this.withTimeout(
      cloud.call('checkout', {
        action: 'activateHold',
        clientOrderId: this._clientOrderId,
        reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
        attemptId: this._attemptId,
        requestHash: this._holdRequestHash,
        holdToken: this._holdToken
      }),
      8000
    )
      .then((data) => {
        if (!self.isCurrentCheckout(generation)) return
        const message = self.validateHoldPayload(data, true, requestStartedAt)
        if (message) {
          const error = new Error(message)
          error.code = 'HOLD_CONFLICT'
          throw error
        }
        self._holdActive = true
        self._resumeHoldOnShow = false
        self._displayPermit = data.displayPermit
        if (data.serverTime) self._serverClockOffset = Date.now() - Number(data.serverTime)
        self.scheduleHoldExpiry(data.displayExpiresAt || data.holdExpiresAt, data.serverTime, requestStartedAt)
        self.setCheckoutStage('qr_visible', { submitting: false, holdActive: true })
      })
      .catch((error) => {
        if (!self.isCurrentCheckout(generation)) return
        if (error && error.code === 'TIMEOUT') {
          // activateHold 是幂等操作；仅自动重试一次，绝不凭未知响应亮码。
          self._activateRetryCount = (self._activateRetryCount || 0) + 1
          if (self._activateRetryCount <= 1) self.activateQrHold(generation, resuming)
          else if (resuming) self.keepHiddenHoldForRetry(error, generation)
          else self.failHoldAttempt(error, generation, () => self.reserveQrHold())
          return
        }
        if (resuming && error && error.code !== 'HOLD_EXPIRED' && error.code !== 'HOLD_CONFLICT') {
          self.keepHiddenHoldForRetry(error, generation)
          return
        }
        self.failHoldAttempt(error, generation, () => self.reserveQrHold())
      })
  },

  keepHiddenHoldForRetry(error, generation) {
    if (!this.isCurrentCheckout(generation)) return
    this._resumeHoldOnShow = true
    this.setCheckoutStage('failed', { submitting: false, holdActive: true })
    const self = this
    wx.showModal({
      title: '收款状态待核验',
      content: '云端暂时无法核验库存锁。收款码已隐藏；若顾客已付款，请恢复网络后重新核验并完成这笔订单，不要开始新订单。' +
        ((error && error.message) ? '\n' + error.message : ''),
      confirmText: '重新核验',
      cancelText: '稍后再试',
      success(res) {
        if (res.confirm && self.isCurrentCheckout(generation)) {
          self._activateRetryCount = 0
          self.activateQrHold(generation, true)
        }
      }
    })
  },

  failHoldAttempt(error, generation, retry) {
    if (!this.isCurrentCheckout(generation)) return
    this.setCheckoutStage('failed', { submitting: false, holdActive: false })
    if (error && (error.code === 'HOLD_EXPIRED' || error.code === 'HOLD_CONFLICT')) {
      const clientOrderId = this._clientOrderId
      const attemptId = this._attemptId
      if (clientOrderId) {
        cloud
          .call('checkout', {
            action: 'cancelHold',
            clientOrderId,
            reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
            attemptId: attemptId || ''
          })
          .catch(() => null)
      }
      this._clientOrderId = ''
      this._attemptId = ''
      this._holdToken = ''
      this._displayPermit = ''
      this._holdRequestHash = ''
    }
    this.onCheckoutFail(error, retry)
  },

  finalizeQrHold(recovered) {
    if ((!recovered && this.data.submitting) || !this._holdActive) return
    if (!recovered) this._finalizeRetryCount = 0
    const generation = this._checkoutGeneration
    const self = this
    // 顾客已付款后立刻遮住二维码，避免网络抖动期间再次扫码。
    this.setCheckoutStage('finalizing', { submitting: true, holdActive: true })
    this.withTimeout(
      cloud.call('checkout', {
        action: 'finalize',
        clientOrderId: this._clientOrderId,
        reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
        attemptId: this._attemptId,
        requestHash: this._holdRequestHash,
        holdToken: this._holdToken,
        displayPermit: this._displayPermit
      }),
      8000
    )
      .then((data) => {
        if (self.isCurrentCheckout(generation)) self.finishCloudOrder(data)
      })
      .catch((error) => {
        if (!self.isCurrentCheckout(generation)) return
        if (error && error.code === 'TIMEOUT') {
          self.recoverFinalizeTimeout(generation, 0)
          return
        }
        self.setCheckoutStage('failed', { submitting: false, holdActive: true })
        self.onCheckoutFail(error, () => self.finalizeQrHold())
      })
  },

  recoverFinalizeTimeout(generation, pass) {
    if (!this.isCurrentCheckout(generation)) return
    const self = this
    this.withTimeout(cloud.call('checkout', this.holdStatusPayload()), 5000)
      .then((data) => {
        if (!self.isCurrentCheckout(generation)) return
        if (data && data.status === 'paid') {
          self.finishCloudOrder(data)
          return
        }
        if (
          data &&
          data.status === 'pending_payment' &&
          pass < 1 &&
          (self._finalizeRetryCount || 0) < 1
        ) {
          self._finalizeRetryCount = (self._finalizeRetryCount || 0) + 1
          self.setData({ submitting: false })
          self.finalizeQrHold(true)
          return
        }
        const error = new Error('完成订单状态暂时无法确认，请勿让顾客再次扫码')
        error.code = data && data.status === 'expired' ? 'HOLD_EXPIRED' : 'TIMEOUT'
        self.setCheckoutStage('failed', { submitting: false, holdActive: true })
        self.onCheckoutFail(error, () => self.finalizeQrHold())
      })
      .catch((error) => {
        if (!self.isCurrentCheckout(generation)) return
        self.setCheckoutStage('failed', { submitting: false, holdActive: true })
        self.onCheckoutFail(error, () => self.finalizeQrHold())
      })
  },

  cancelQrHold(options) {
    options = options || {}
    if (this._cancelingHold || !this._clientOrderId) return
    if (this.data.checkoutStage === 'finalizing') return
    this.clearHoldTimer()
    this.nextCheckoutGeneration()
    this._cancelingHold = true
    const self = this
    const clientOrderId = this._clientOrderId
    const payload = {
      action: 'cancelHold',
      clientOrderId,
      reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
      attemptId: this._attemptId || ''
    }
    this.setCheckoutStage('canceling', { submitting: true, holdActive: false })
    this.withTimeout(cloud.call('checkout', payload), 8000)
      .then(() => self.finishCancelHold())
      .catch((error) => {
        self.finishCancelHold()
        if (options.silent || self._pageAlive === false) return
        wx.showModal({
          title: '释放库存失败',
          content: ((error && error.message) || '网络异常') + '。锁定最迟会在 5 分钟后自动失效。',
          showCancel: false
        })
      })
  },

  finishCancelHold() {
    this._cancelingHold = false
    this._resumeHoldOnShow = false
    this._holdActive = false
    this._holdRequestHash = ''
    this._holdToken = ''
    this._displayPermit = ''
    this._clientOrderId = ''
    this._attemptId = ''
    if (this._pageAlive !== false) {
      this.setCheckoutStage('idle', { submitting: false, holdActive: false })
    }
  },

  clearHoldTimer() {
    if (!this._holdTimer) return
    clearTimeout(this._holdTimer)
    this._holdTimer = null
  },

  scheduleHoldExpiry(expiresAt, serverTime, requestStartedAt) {
    this.clearHoldTimer()
    // 请求发出时间早于服务端回包时间，用它作基准可避免慢响应延长亮码有效期。
    const localExpiresAt = requestStartedAt && serverTime
      ? Number(requestStartedAt) + Number(expiresAt) - Number(serverTime) - 1000
      : Number(expiresAt) + Number(this._serverClockOffset || 0)
    const delay = Math.max(0, localExpiresAt - Date.now())
    const self = this
    this._holdTimer = setTimeout(() => {
      self._holdTimer = null
      if (!self._holdActive) return
      self.setCheckoutStage('expired', { submitting: false, holdActive: false })
      self.cancelQrHold({ silent: true })
      wx.showModal({
        title: '库存锁定已到期',
        content: '为避免顾客付款后缺货，收款码已关闭。请重新确认库存后再亮码。',
        showCancel: false
      })
    }, delay)
  },

  commitToCloud() {
    if (!this.lastResult) return

    const self = this
    this.setData({ submitting: true })
    this.withTimeout(cloud.call('checkout', this.cloudOrderPayload()), 8000)
      .then((data) => self.finishCloudOrder(data))
      .catch((e) => {
        self.setData({ submitting: false })
        self.onCheckoutFail(e, () => self.commitToCloud())
      })
  },

  clearCartAfterStockShortage(detail) {
    this.clearHoldTimer()
    this.nextCheckoutGeneration()

    // 正常情况下 SHORT 发生在锁库存之前；这里仍兼容极端并发，避免残留旧锁。
    const heldOrderId = this._holdActive && this._clientOrderId ? this._clientOrderId : ''
    if (heldOrderId) {
      cloud
        .call('checkout', {
          action: 'cancelHold',
          clientOrderId: heldOrderId,
          reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
          attemptId: this._attemptId || ''
        })
        .catch(() => null)
    }

    this._holdActive = false
    this._holdRequestHash = ''
    this._holdToken = ''
    this._displayPermit = ''
    this._clientOrderId = ''
    this._attemptId = ''
    this.lines = []
    this.lastResult = null
    this.setCheckoutStage('failed', { submitting: false, holdActive: false })

    store.clearCart()
    store.flush()
    if (sync.ready()) sync.pullOnce()

    const name = (detail && detail.name) || '商品'
    const remain = detail && detail.remain !== undefined ? detail.remain : 0
    const want = detail && detail.want !== undefined ? detail.want : 0
    wx.showModal({
      title: '库存不足，购物车已清空',
      content:
        name +
        ' 当前可用库存只剩 ' +
        remain +
        ' 个，这单需要 ' +
        want +
        ' 个。库存可能已被其他收银员锁定，请重新选品。',
      showCancel: false,
      success() {
        wx.navigateBack({ delta: 1 })
      }
    })
  },

  onCheckoutFail(e, retry) {
    if (store.getMode() === 'team') {
      diagnosticLog.record('checkout_error', {
        code: (e && e.code) || 'UNKNOWN',
        orderId: this._clientOrderId || '',
        stage: this.data.checkoutStage
      })
    }
    if (appVersion.isHandledError(e)) return
    const code = e && e.code
    const detail = e && e.detail
    const self = this

    if (code === 'SHORT') {
      this.clearCartAfterStockShortage(detail)
      return
    }

    if (code === 'HOLD_EXPIRED' || code === 'HOLD_CONFLICT') {
      this.clearHoldTimer()
      this.nextCheckoutGeneration()
      const clientOrderId = this._clientOrderId
      const attemptId = this._attemptId
      if (clientOrderId) {
        cloud
          .call('checkout', {
            action: 'cancelHold',
            clientOrderId,
            reservationProtocolVersion: RESERVATION_PROTOCOL_VERSION,
            attemptId: attemptId || ''
          })
          .catch(() => null)
      }
      this._holdActive = false
      this._holdRequestHash = ''
      this._holdToken = ''
      this._displayPermit = ''
      this._clientOrderId = ''
      this._attemptId = ''
      this.setCheckoutStage('failed', { submitting: false, holdActive: false })
      wx.showModal({
        title: '库存锁定已失效',
        content: '请返回购物车核对库存后重新确认收款。',
        showCancel: false
      })
      return
    }

    if (code === 'STOCK_BUSY') {
      this.setCheckoutStage('failed', { submitting: false, holdActive: false })
      wx.showModal({
        title: '库存正在被多人操作',
        content: '云端正在处理其他收银员的库存请求，本次没有亮码、也没有扣库存。请重新确认后再试。',
        confirmText: '重新确认',
        cancelText: '返回购物车',
        success(res) {
          if (res.confirm && retry) retry()
          else wx.navigateBack({ delta: 1 })
        }
      })
      return
    }

    if (code === 'TIMEOUT') {
      wx.showModal({
        title: '网络超时',
        content: '这单可能已经成交了。点重试会先查一次，不会重复扣库存。',
        confirmText: '重试',
        cancelText: '等一下',
        success(res) {
          if (res.confirm && retry) retry()
        }
      })
      return
    }

    wx.showModal({
      title: '结算失败',
      content: (e && e.message) || '请重试',
      showCancel: false
    })
  }
})

function toLocalOrder(d) {
  return {
    id: d.id,
    no: d.orderNo || '',
    items: (d.items || []).map((it) => ({
      goodsId: it.goodsId,
      name: it.name,
      unit: it.unit,
      qty: it.qty,
      price: it.price,
      basePrice: it.basePrice === undefined ? it.price : it.basePrice,
      cost: it.lineCost,
      unitCost: it.unitCost,
      lineCost: it.lineCost,
      inventoryCost: it.inventoryCost,
      inventoryCostKnown: !!it.inventoryCostKnown,
      discountType: it.discountType,
      discountValue: it.discountValue,
      lineOriginal: it.lineOriginal,
      lineSubtotal: it.lineSubtotal,
      lineDiscount: it.lineDiscount,
      linePaid: it.linePaid,
      lineProfit: it.lineProfit == null ? null : it.lineProfit,
      stockTracked: !!it.stockTracked,
      deductedQty: it.deductedQty || 0
    })),
    itemCount: d.itemCount || 0,
    originalAmount: d.originalAmount || 0,
    itemDiscount: d.itemDiscount || 0,
    orderDiscount: d.orderDiscount || 0,
    roundOff: d.roundOff || 0,
    receivable: d.receivable || 0,
    paidAmount: d.paidAmount || 0,
    changeAmount: d.changeAmount == null ? null : d.changeAmount,
    costTotal: d.costTotal == null ? null : d.costTotal,
    profit: d.profit == null ? null : d.profit,
    payMethod: d.payMethod || '',
    creditName: d.creditName || '',
    creditPhone: d.creditPhone || '',
    settled: d.settled !== false,
    settledAt: d.settledAt || null,
    remark: d.remark || '',
    status: d.status || 'paid',
    createdAt: d.createdAt || Date.now(),
    updatedAt: d.updatedAt || d.createdAt || Date.now(),
    voidedAt: d.voidedAt || null,
    operator: d.operator || '',
    operatorName: d.operatorName || '',
    schemaVersion: d.schemaVersion || 1,
    voidReason: d.voidReason || ''
  }
}
