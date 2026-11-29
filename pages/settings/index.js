const store = require('../../core/store')
const procurement = require('../../core/procurement')
const storage = require('../../core/storage')
const access = require('../../core/access')
const cloud = require('../../core/cloud')
const paymentQr = require('../../core/payment-qr')
const sync = require('../../core/sync')
const appVersion = require('../../core/app-version')

const ROUND_OPTIONS = [
  { key: 'none', name: '不抹零' },
  { key: 'round_jiao', name: '抹到角' },
  { key: 'floor_yuan', name: '抹零到元' },
  { key: 'round_yuan', name: '四舍五入到元' },
  { key: 'ceil_yuan', name: '进位到元' }
]

Page({
  data: {
    qrWechat: '',
    qrAlipay: '',
    vibrate: true,
    mergeSame: true,
    checkoutProfitExpanded: false,
    allowNegativeStock: false,
    roundOptions: ROUND_OPTIONS,
    roundIndex: 0,
    catCount: 0,
    goodsCount: 0,
    storageText: '0 KB',
    version: appVersion.LABEL,
    isTeam: false,
    canManage: true,
    canManageCategory: true,
    syncOwnerPaymentQr: true,
    qrCanEdit: true,
    qrModeHint: '',
    clearingBusiness: false
  },

  onShow() {
    this.reload()
  },

  reload() {
    const s = store.getState()
    const st = s.shop.settings
    const idx = ROUND_OPTIONS.map((o) => o.key).indexOf(st.roundOffRule)
    const info = storage.info()
    const isTeam = access.isTeam()
    const syncOwnerPaymentQr = st.syncOwnerPaymentQr !== false
    const useLocalQr = isTeam && !syncOwnerPaymentQr
    const localQr = useLocalQr ? paymentQr.get() : null
    const canManage = access.isOwner()

    this.setData({
      qrWechat: useLocalQr ? localQr.wechat : st.payQrWechat || '',
      qrAlipay: useLocalQr ? localQr.alipay : st.payQrAlipay || '',
      vibrate: !!st.vibrate,
      mergeSame: !!st.mergeSame,
      checkoutProfitExpanded: !!st.checkoutProfitExpanded,
      allowNegativeStock: !!st.allowNegativeStock,
      roundIndex: idx < 0 ? 0 : idx,
      catCount: s.categories.length,
      goodsCount: s.goods.length,
      storageText: info.currentSize + ' KB',
      isTeam,
      canManage,
      canManageCategory: access.can('manageCategory'),
      syncOwnerPaymentQr,
      qrCanEdit: !isTeam || !syncOwnerPaymentQr || canManage,
      qrModeHint: isTeam
        ? syncOwnerPaymentQr
          ? canManage
            ? '已同步给所有店员；关闭后每台手机使用自己的本地收款码。'
            : '当前统一使用店主的收款码，只有店主可以修改。'
          : '当前使用本机私有收款码，只保存在这台手机，不会同步给其他成员。'
        : '上传你自己的收款码图片，微信/支付宝收款时会全屏亮给顾客扫。'
    })
  },

  /* ---------------------------- 收款码 ---------------------------- */

  goMembers() {
    if (!access.guardOwner('仅店长可管理店员权限')) return
    wx.navigateTo({ url: '/pages/members/index' })
  },

  pickQr(e) {
    if (!this.data.qrCanEdit) {
      wx.showToast({ title: '当前统一使用店主收款码', icon: 'none' })
      return
    }
    const which = e.currentTarget.dataset.which
    const self = this

    wx.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success(res) {
        const temp = res.tempFilePaths[0]
        if (access.isTeam() && self.data.syncOwnerPaymentQr) {
          wx.showLoading({ title: '上传中' })
          let uploadedFileId = ''
          cloud
            .uploadShopImage(temp, which)
            .then((fileId) => {
              uploadedFileId = fileId
              const patch = {}
              if (which === 'wechat') patch.payQrWechat = fileId
              else patch.payQrAlipay = fileId
              return cloud.call('shop', { action: 'updateShop', settings: patch }).then(() => patch)
            })
            .then((patch) => {
              store.updateSettings(patch)
              store.flush()
              self.reload()
              wx.hideLoading()
              wx.showToast({ title: '已保存', icon: 'none' })
            })
            .catch((error) => {
              if (uploadedFileId) {
                cloud.call('shop', { action: 'discardPaymentFile', fileId: uploadedFileId })
                  .catch(() => null)
              }
              wx.hideLoading()
              if (appVersion.isHandledError(error)) return
              wx.showModal({
                title: '上传失败',
                content: String((error && error.message) || error),
                showCancel: false
              })
            })
          return
        }
        self.saveQrToDevice(temp, which)
      }
    })
  },

  saveQrToDevice(tempFilePath, which) {
    const self = this
    wx.saveFile({
      tempFilePath,
      success(saved) {
        const path = saved.savedFilePath
        if (access.isTeam()) {
          const previous = paymentQr.get()[which]
          if (!paymentQr.set(which, path)) {
            self.removeSavedQr(path)
            wx.showToast({ title: '保存失败，请清理存储空间', icon: 'none' })
            return
          }
          self.removeSavedQr(previous)
        } else {
          const field = which === 'wechat' ? 'payQrWechat' : 'payQrAlipay'
          const previous = store.getState().shop.settings[field] || ''
          const patch = {}
          patch[field] = path
          store.updateSettings(patch)
          store.flush()
          self.removeSavedQr(previous)
        }
        self.reload()
        wx.showToast({ title: '已保存到当前手机', icon: 'none' })
      },
      fail() {
        wx.showToast({ title: '保存失败，换张图试试', icon: 'none' })
      }
    })
  },

  removeSavedQr(path) {
    if (!path || typeof wx.removeSavedFile !== 'function') return
    wx.removeSavedFile({ filePath: path, fail() {} })
  },

  previewQr(e) {
    const src = e.currentTarget.dataset.src
    if (!src) return
    wx.previewImage({ urls: [src], current: src })
  },

  clearQr(e) {
    if (!this.data.qrCanEdit) {
      wx.showToast({ title: '当前统一使用店主收款码', icon: 'none' })
      return
    }
    const which = e.currentTarget.dataset.which
    const self = this
    wx.showModal({
      title: '删除收款码',
      content: '删除后结算页不再显示收款码',
      success(res) {
        if (!res.confirm) return
        const patch = {}
        if (which === 'wechat') patch.payQrWechat = ''
        else patch.payQrAlipay = ''
        if (access.isTeam() && self.data.syncOwnerPaymentQr) {
          cloud
            .call('shop', { action: 'updateShop', settings: patch })
            .then(() => {
              store.updateSettings(patch)
              store.flush()
              self.reload()
            })
            .catch((error) => {
              if (appVersion.isHandledError(error)) return
              wx.showToast({ title: String((error && error.message) || error), icon: 'none' })
            })
        } else if (access.isTeam()) {
          const previous = paymentQr.get()[which]
          if (!paymentQr.clear(which)) {
            wx.showToast({ title: '删除失败，请重试', icon: 'none' })
            return
          }
          self.removeSavedQr(previous)
          self.reload()
        } else {
          const previous =
            which === 'wechat'
              ? store.getState().shop.settings.payQrWechat
              : store.getState().shop.settings.payQrAlipay
          store.updateSettings(patch)
          store.flush()
          self.removeSavedQr(previous)
          self.reload()
        }
      }
    })
  },

  onQrSyncChange(e) {
    if (!access.guardOwner('仅店长可切换收款码同步方式')) {
      this.reload()
      return
    }
    const next = !!e.detail.value
    const previous = this.data.syncOwnerPaymentQr
    this.setData({ syncOwnerPaymentQr: next })
    cloud
      .call('shop', { action: 'updateShop', settings: { syncOwnerPaymentQr: next } })
      .then((info) => {
        const settings = info && info.settings
        store.updateSettings(
          settings && typeof settings === 'object'
            ? settings
            : { syncOwnerPaymentQr: next }
        )
        store.flush()
        this.reload()
        wx.showToast({ title: next ? '已同步店主收款码' : '已改为各自本地收款码', icon: 'none' })
      })
      .catch((error) => {
        this.setData({ syncOwnerPaymentQr: previous })
        this.reload()
        if (appVersion.isHandledError(error)) return
        wx.showToast({ title: String((error && error.message) || error), icon: 'none' })
      })
  },

  /* ---------------------------- 收银偏好 ---------------------------- */

  onVibrate(e) {
    store.updateSettings({ vibrate: e.detail.value })
    store.flush()
  },

  onMerge(e) {
    store.updateSettings({ mergeSame: e.detail.value })
    store.flush()
  },

  onCheckoutProfitExpanded(e) {
    store.updateSettings({ checkoutProfitExpanded: !!e.detail.value })
    store.flush()
    this.setData({ checkoutProfitExpanded: !!e.detail.value })
  },

  onOversell(e) {
    if (access.isTeam()) {
      this.setData({ allowNegativeStock: false })
      wx.showToast({ title: '多人版固定禁止超卖', icon: 'none' })
      return
    }
    const on = e.detail.value
    const self = this

    if (!on) {
      store.updateSettings({ allowNegativeStock: false })
      store.flush()
      return
    }

    wx.showModal({
      title: '允许卖超库存？',
      content: '打开后，库存为 0 或不够时也能结算，库存会变成负数。只在你确定库存数字不准时再开。',
      confirmColor: '#E5484D',
      success(r) {
        if (!r.confirm) {
          self.setData({ allowNegativeStock: false })
          return
        }
        store.updateSettings({ allowNegativeStock: true })
        store.flush()
      }
    })
  },

  onRoundChange(e) {
    const idx = Number(e.detail.value)
    if (access.isTeam()) {
      if (!access.guardOwner('仅店长可修改默认抹零')) return
      const previous = this.data.roundIndex
      cloud
        .call('shop', {
          action: 'updateShop',
          settings: { roundOffRule: ROUND_OPTIONS[idx].key }
        })
        .then(() => {
          store.updateSettings({ roundOffRule: ROUND_OPTIONS[idx].key })
          store.flush()
          this.setData({ roundIndex: idx })
        })
        .catch((error) => {
          this.setData({ roundIndex: previous })
          if (appVersion.isHandledError(error)) return
          wx.showToast({ title: String((error && error.message) || error), icon: 'none' })
        })
      return
    }
    store.updateSettings({ roundOffRule: ROUND_OPTIONS[idx].key })
    store.flush()
    this.setData({ roundIndex: idx })
  },

  /* ---------------------------- 商品与分类 ---------------------------- */

  goCategory() {
    if (!access.guard('manageCategory', '店长未开放分类管理权限')) return
    wx.navigateTo({ url: '/pages/category/index' })
  },

  /* ---------------------------- 数据 ---------------------------- */

  loadDemo() {
    if (access.isTeam()) {
      wx.showToast({ title: '示例数据仅供单人版使用', icon: 'none' })
      return
    }
    const self = this
    wx.showModal({
      title: '添加示例商品',
      content: '会往仓库里加 6 个示例商品，不会删除已有数据',
      success(res) {
        if (!res.confirm) return
        store.loadDemo()
        store.flush()
        self.reload()
        wx.showToast({ title: '已添加', icon: 'none' })
      }
    })
  },

  goDiagnostics() {
    wx.navigateTo({ url: '/pages/diagnostics/index' })
  },

  migrateCreditData() {
    if (!access.isTeam() || !access.guardOwner('只有店长可以加密旧赊账资料')) return
    if (this.data.migratingCredit) return
    const self = this
    wx.showModal({
      title: '加密旧赊账资料',
      content: '会将当前摊位旧订单里的顾客姓名和手机号转换为云端密文。请先确认开发人员已给 checkout 和 sync 云函数配置同一把密钥。',
      success(res) {
        if (!res.confirm) return
        self.setData({ migratingCredit: true })
        wx.showLoading({ title: '正在加密', mask: true })
        let cursor = ''
        let total = 0
        const next = () => cloud.call('checkout', { action: 'migrateCredit', cursor })
          .then((page) => {
            total += Number(page.migrated) || 0
            cursor = page.cursor || cursor
            return page.hasMore ? next() : total
          })
        next().then((count) => {
          wx.hideLoading()
          self.setData({ migratingCredit: false })
          wx.showModal({ title: '加密完成', content: '已转换 ' + count + ' 笔旧赊账订单。', showCancel: false })
        }).catch((error) => {
          wx.hideLoading()
          self.setData({ migratingCredit: false })
          wx.showModal({ title: '加密未完成', content: String((error && error.message) || error), showCancel: false })
        })
      }
    })
  },

  resetAll() {
    if (access.isTeam()) {
      wx.showToast({ title: '多人版不能从本机清空云端数据', icon: 'none' })
      return
    }
    const self = this
    wx.showModal({
      title: '清空所有数据',
      content: '商品、订单、设置及本机采购草稿都会删除，且无法恢复。确定吗？',
      confirmColor: '#E5484D',
      success(res) {
        if (!res.confirm) return
        try {
          procurement.clear()
          store.resetAll()
          self.reload()
          wx.showToast({ title: '已清空', icon: 'none' })
        } catch (error) {
          wx.showModal({ title: '清空失败', content: String(error && error.message || error), showCancel: false })
        }
      }
    })
  },

  clearTeamBusinessData() {
    if (!access.isTeam() || !access.guardOwner('只有店长可以清除全部经营数据')) return
    if (this.data.clearingBusiness) return
    const self = this
    wx.showModal({
      title: '清除全部经营数据？',
      content:
        '将永久删除全部商品、分类、库存、订单和库存流水，并清空所有成员设备上的经营缓存。摊位、成员、邀请码和收款设置会保留。请先确认没有顾客正在付款。',
      confirmText: '继续',
      confirmColor: '#E5484D',
      success(first) {
        if (!first.confirm) return
        wx.showModal({
          title: '最后确认',
          content: '删除后无法恢复。请输入“清空”后确认。',
          editable: true,
          placeholderText: '请输入：清空',
          confirmText: '永久清除',
          confirmColor: '#E5484D',
          success(second) {
            if (!second.confirm) return
            if (String(second.content || '').trim() !== '清空') {
              wx.showToast({ title: '输入不正确，已取消', icon: 'none' })
              return
            }

            self.setData({ clearingBusiness: true })
            sync.stop()
            wx.showLoading({ title: '正在清除', mask: true })
            cloud
              .call('shop', { action: 'clearBusinessData' })
              .then((info) => {
                store.resetBusinessData({
                  businessEpoch: Number(info && info.businessEpoch) || 0,
                  resetAt: Number(info && info.resetAt) || Date.now(),
                  defaultCategoryVersion: Number(info && info.defaultCategoryVersion) || 1,
                  shop: { name: (info && info.name) || store.getState().shop.name }
                })
                sync.resetCursor()
                sync.start()
                self.setData({ clearingBusiness: false })
                self.reload()
                wx.hideLoading()
                wx.showModal({
                  title: '已清除',
                  content: '经营数据已清空，摊位、成员、邀请码和收款设置均已保留。',
                  showCancel: false
                })
              })
              .catch((error) => {
                if (!appVersion.isHandledError(error)) sync.start()
                self.setData({ clearingBusiness: false })
                wx.hideLoading()
                if (appVersion.isHandledError(error)) return
                wx.showModal({
                  title: '清除失败',
                  content: String((error && error.message) || error),
                  showCancel: false
                })
              })
          }
        })
      }
    })
  }
})
