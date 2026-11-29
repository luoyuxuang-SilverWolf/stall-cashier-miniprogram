const store = require('../../core/store')
const money = require('../../core/money')
const cloud = require('../../core/cloud')
const sync = require('../../core/sync')
const auth = require('../../core/auth')
const access = require('../../core/access')
const memberName = require('../../core/member-name')
const appVersion = require('../../core/app-version')

const ROLE_NAME = { owner: '店长', staff: '店员' }

/** 把云端返回的成员信息写回本地档案（含角色） */
function saveMe(info) {
  const me = (info && info.me) || {}
  const cur = auth.getProfile()
  const nameIssue = me.nameIssue || ''
  auth.saveProfile({
    name: nameIssue ? '' : me.name || cur.name,
    avatar: me.avatar || cur.avatar,
    role: nameIssue ? '' : me.role || cur.role,
      nameIssue,
      permissions: me.permissions
  })
  if (info) {
    const remoteEpoch = Math.max(0, Math.round(Number(info.businessEpoch) || 0))
    const localEpoch = Math.max(
      0,
      Math.round(Number(store.getState().shop.businessEpoch) || 0)
    )
    if (remoteEpoch !== localEpoch) {
      store.resetBusinessData({
        businessEpoch: remoteEpoch,
        shop: { name: info.name || store.getState().shop.name }
      })
      sync.resetCursor()
    } else if (info.name) {
      store.updateShop({ name: info.name })
    }
  }
  if (info && info.settings) store.updateSettings(info.settings)
  store.flush()
  if (nameIssue) {
    sync.stop()
    if (store.getMode() === 'team') store.setMode('single')
  }
  else if (store.getMode() === 'team' && cloud.getShopId()) sync.start()
}

Page({
  data: {
    shopName: '',
    todayText: '0.00',
    countText: '0',
    teamDesc: '',
    teamBound: false,
    modeDesc: '',
    isTeam: false,
    profName: '',
    profAvatar: '',
    profileDesc: '',
    loggedIn: false,
    avatarChar: '摆',
    badge: '未登录',
    subDesc: '',
    canManageShop: true,
    version: appVersion.LABEL
  },

  onShow() {
    this.reload()
    this.refreshTeam()
  },

  onPullDownRefresh() {
    const finish = () => {
      this.reload()
      wx.stopPullDownRefresh()
    }
    const refreshTeam = () => Promise.resolve(this.refreshTeam())
    const task = sync.ready() ? sync.pullOnce() : null
    Promise.resolve(task).then(refreshTeam, refreshTeam).then(finish, finish)
  },

  reload() {
    const s = store.getState()
    const now = Date.now()
    const sum = store.summarize(store.ordersBetween(store.startOfDay(now), now + 1))

    const profile = auth.getProfile()
    const loggedIn = !!profile.name
    const roleName = ROLE_NAME[profile.role] || ''
    const team = store.getMode() === 'team'

    const created = s.createdAt || now
    const days = Math.max(1, Math.ceil((now - created) / 86400000))

    let badge = '单人版'
    if (!loggedIn) badge = '未登录'
    else if (team && roleName) badge = roleName

    this.setData({
      shopName: s.shop.name,
      todayText: money.format(sum.receivable),
      countText: String(sum.count),
      isTeam: team,
      modeDesc: team ? '多人版 · 强制联网' : '单人版 · 离线可用',
      profName: profile.name,
      profAvatar: profile.avatar,
      profileDesc: [profile.name, roleName].filter(Boolean).join(' · ') || '还没设置称呼',
      loggedIn,
      avatarChar: profile.name ? profile.name.slice(0, 1) : '摆',
      badge,
      subDesc: loggedIn
        ? '使用摆摊记账本的第 ' + days + ' 天'
        : '点这里设置头像和称呼',
      canManageShop: access.isOwner()
    })
  },

  goProfile() {
    wx.navigateTo({ url: '/pages/login/index' })
  },

  /* ---------------------------- 收银模式 ---------------------------- */

  onMode() {
    const self = this
    const cur = store.getMode()

    wx.showActionSheet({
      itemList: ['单人版（离线可用）', '多人版（多人共享库存）'],
      success(res) {
        const next = res.tapIndex === 1 ? 'team' : 'single'
        if (next === cur) return
        if (next === 'team' && appVersion.guardTeamEntry()) return

        const checked = memberName.validate(auth.getProfile().name)
        if (next === 'team' && (!auth.hasProfile() || !checked.ok)) {
          wx.showModal({
            title: '先登录再切',
            content: auth.getProfile().nameIssue || checked.message || '请先设置有效且唯一的称呼。',
            confirmText: '去登录',
            cancelText: '算了',
            success(r) {
              if (r.confirm) self.goProfile()
            }
          })
          return
        }

        if (next === 'team' && cloud.getShopId()) {
          wx.showLoading({ title: '校验称呼' })
          cloud
            .call('shop', { action: 'info' })
            .then((info) => {
              wx.hideLoading()
              if (!info || !info.me) throw new Error('云端成员关系无效')
              saveMe(info)
              if (info.me.nameIssue) {
                self.promptNameIssue(info)
                return
              }
              self.confirmModeSwitch(next)
            })
            .catch((error) => {
              wx.hideLoading()
              if (appVersion.isHandledError(error)) return
              wx.showModal({
                title: '暂时不能进入多人版',
                content: String((error && error.message) || error),
                showCancel: false
              })
            })
          return
        }

        self.confirmModeSwitch(next)
      }
    })
  },

  confirmModeSwitch(next) {
    if (next === 'team' && appVersion.guardTeamEntry()) return
    const self = this
    wx.showModal({
      title: next === 'team' ? '切换到多人版' : '切换到单人版',
      content:
        next === 'team'
          ? '多人版是另一套数据：商品、订单、库存都来自云端，需要先创建或加入摊位。单人版的数据不会丢，随时可以切回来。'
          : '将回到单人版的数据。多人版的数据保留在本机，随时可以切回去。',
      success(r) {
        if (!r.confirm) return
        sync.stop()
        sync.resetCursor()
        store.setMode(next)
        if (next === 'team' && cloud.getShopId()) sync.start()
        self.reload()
        self.refreshTeam()
        wx.showToast({ title: '已切换', icon: 'none' })
      }
    })
  },

  onNameInput(e) {
    // 不写回 data，避免中文输入法被打断
    this._nameDraft = e.detail.value
  },

  onNameBlur() {
    if (!access.guardOwner('仅店长可修改摊位名')) {
      this.reload()
      return
    }
    const raw = this._nameDraft === undefined ? this.data.shopName : this._nameDraft
    const name = String(raw || '').trim() || '我的摊位'
    this._nameDraft = undefined

    store.updateShop({ name })
    store.flush()
    this.setData({ shopName: name })
    if (store.getMode() === 'team' && cloud.getShopId()) {
      cloud.call('shop', { action: 'updateShop', name }).catch((e) => {
        if (appVersion.isHandledError(e)) return
        wx.showToast({ title: String((e && e.message) || e), icon: 'none' })
      })
    }
  },

  /* ---------------------------- 多人收银 ---------------------------- */

  refreshTeam() {
    if (store.getMode() !== 'team') return

    if (!cloud.enabled()) {
      this.setData({ teamDesc: '未启用云环境', teamBound: false })
      return
    }

    if (!cloud.getShopId()) {
      this.setData({ teamDesc: '创建或加入摊位，多台手机共享库存', teamBound: false })
      return
    }

    const self = this
    const boundShopId = cloud.getShopId()
    return cloud
      .call('shop', { action: 'info' })
      .then((info) => {
        if (!info) {
          self.handleInvalidTeamBinding({ code: 'NO_SHOP' }, boundShopId)
          return
        }
        const owner = info.me && info.me.role === 'owner'
        self.setData({
          teamDesc: owner
            ? '摊位码 ' + info.code + ' · ' + info.memberCount + ' 人'
            : '已加入摊位 · ' + info.memberCount + ' 人',
          teamBound: true
        })
        saveMe(info)
        self.promptNameIssue(info)
        self.reload()
      })
      .catch((error) => {
        if (appVersion.isHandledError(error)) return
        if (self.handleInvalidTeamBinding(error, boundShopId)) return
        self.setData({ teamDesc: '已绑定，云端连不上', teamBound: true })
      })
  },

  promptNameIssue(info) {
    const issue = info && info.me && info.me.nameIssue
    if (!issue || this._shownNameIssue === issue) return
    this._shownNameIssue = issue
    const self = this
    wx.showModal({
      title: '称呼需要修改',
      content: issue + '。称呼只能包含中文、英文字母和数字，并且同一摊位内不能重名。',
      confirmText: '去修改',
      showCancel: false,
      success() {
        self.goProfile()
      }
    })
  },

  ensureProfileName() {
    const checked = memberName.validate(auth.getProfile().name)
    if (checked.ok) return true
    wx.showModal({
      title: '请先修改称呼',
      content: checked.message + '。称呼只能包含中文、英文字母和数字。',
      confirmText: '去修改',
      showCancel: false,
      success: () => this.goProfile()
    })
    return false
  },

  handleInvalidTeamBinding(error, expectedShopId) {
    if (!error || error.code !== 'NO_SHOP') return false
    // 忽略旧请求的迟到结果，避免误清除刚创建/加入的新摊位。
    if (expectedShopId && cloud.getShopId() !== expectedShopId) return true
    if (!sync.handleMembershipError(error)) return false
    this.reload()
    this.setData({ teamDesc: '摊位已失效，请重新创建或加入', teamBound: false })
    return true
  },

  showTeamBindOptions() {
    const self = this
    wx.showActionSheet({
      itemList: ['我是店主，创建摊位', '我是店员，输入摊位码'],
      success(res) {
        if (res.tapIndex === 0) self.createShop()
        else self.joinShop()
      }
    })
  },

  onTeam() {
    if (appVersion.guardTeamEntry()) return
    if (!cloud.enabled()) {
      wx.showModal({
        title: '还没启用云环境',
        content:
          '打开 core/cloud.js，把 ENV 换成云开发控制台里的环境 ID（形如 cloud1-8gxxxxxx），保存后重新编译。',
        showCancel: false
      })
      return
    }

    if (cloud.getShopId()) {
      this.showTeamInfo()
      return
    }

    this.showTeamBindOptions()
  },

  createShop() {
    if (appVersion.guardTeamEntry()) return
    if (!this.ensureProfileName()) return
    const self = this
    wx.showLoading({ title: '创建中' })

    cloud
      .call('shop', {
        action: 'create',
        name: store.getState().shop.name,
        nick: auth.getProfile().name,
        avatar: auth.getProfile().avatar,
        settings: {
          roundOffRule: store.getState().shop.settings.roundOffRule,
          syncOwnerPaymentQr: true,
          payQrWechat: '',
          payQrAlipay: ''
        }
      })
      .then((info) => {
        sync.stop()
        sync.resetCursor()
        if (info.alreadyExisted) store.resetAll()
        cloud.setShopId(info.shopId)
        saveMe(info)
        if (!info.alreadyExisted) store.markAllDirty()
        store.flush()
        sync.start()
        self.refreshTeam()
        wx.hideLoading()
        wx.showModal({
          title: '摊位创建成功',
          content: '摊位码：' + info.code + '\n把这一串发给一起收银的人，他们输入后就能共享库存。',
          showCancel: false
        })
      })
      .catch((e) => {
        wx.hideLoading()
        if (appVersion.isHandledError(e)) return
        wx.showModal({ title: '创建失败', content: String((e && e.message) || e), showCancel: false })
      })
  },

  joinShop() {
    if (appVersion.guardTeamEntry()) return
    if (!this.ensureProfileName()) return
    const self = this
    wx.showModal({
      title: '输入摊位码',
      editable: true,
      placeholderText: '6 位数字',
      success(res) {
        if (!res.confirm) return
        const code = String(res.content || '').trim()
        if (!/^\d{6}$/.test(code)) {
          wx.showToast({ title: '摊位码是 6 位数字', icon: 'none' })
          return
        }

        wx.showLoading({ title: '加入中' })
        cloud
          .call('shop', {
            action: 'join',
            code,
            nick: auth.getProfile().name,
            avatar: auth.getProfile().avatar
          })
          .then((info) => {
            sync.stop()
            sync.resetCursor()
            store.resetAll()
            cloud.setShopId(info.shopId)
            saveMe(info)
            sync.start()
            self.refreshTeam()
            wx.hideLoading()
            wx.showToast({ title: '已加入', icon: 'none' })
          })
          .catch((e) => {
            wx.hideLoading()
            if (appVersion.isHandledError(e)) return
            wx.showModal({
              title: '加入失败',
              content: String((e && e.message) || e),
              showCancel: false
            })
          })
      }
    })
  },

  showTeamInfo() {
    const self = this
    const boundShopId = cloud.getShopId()
    cloud
      .call('shop', { action: 'info' })
      .then((info) => {
        if (!info) return
        saveMe(info)
        if (auth.getProfile().role === 'owner') {
          wx.showActionSheet({
            itemList: [
              '复制摊位码 ' + info.code,
              '成员管理',
              '重置摊位码',
              '解散摊位（删除全部数据）'
            ],
            success(result) {
              if (result.tapIndex === 0) wx.setClipboardData({ data: info.code })
              else if (result.tapIndex === 1) wx.navigateTo({ url: '/pages/members/index' })
              else if (result.tapIndex === 2) self.confirmResetCode()
              else if (result.tapIndex === 3) self.confirmDissolveShop()
            }
          })
          return
        }
        wx.showActionSheet({
          itemList: ['退出这个摊位'],
          success(result) {
            if (result.tapIndex === 0) self.confirmLeaveShop()
          }
        })
      })
      .catch((e) => {
        if (appVersion.isHandledError(e)) return
        if (self.handleInvalidTeamBinding(e, boundShopId)) {
          if (!cloud.getShopId()) self.showTeamBindOptions()
          return
        }
        wx.showToast({ title: String((e && e.message) || e), icon: 'none' })
      })
  },

  confirmResetCode() {
    const self = this
    wx.showModal({
      title: '重置摊位码',
      content: '旧摊位码会立即失效，已加入的成员不受影响。',
      confirmColor: '#E5484D',
      success(result) {
        if (!result.confirm) return
        cloud
          .call('shop', { action: 'resetCode' })
          .then((info) => {
            saveMe(info)
            self.refreshTeam()
            wx.showModal({
              title: '新摊位码',
              content: info.code,
              confirmText: '复制',
              success(copyResult) {
                if (copyResult.confirm) wx.setClipboardData({ data: info.code })
              }
            })
          })
          .catch((error) => {
            if (appVersion.isHandledError(error)) return
            wx.showToast({ title: String((error && error.message) || error), icon: 'none' })
          })
      }
    })
  },

  confirmDissolveShop() {
    const self = this
    wx.showModal({
      title: '解散摊位',
      content:
        '这是不可恢复的操作。摊位的商品、分类、库存、订单、库存流水、邀请码、共享收款码和全部成员关系都会永久删除；所有店员将自动退出多人版。',
      confirmText: '继续',
      cancelText: '取消',
      confirmColor: '#E5484D',
      success(result) {
        if (!result.confirm) return
        self.confirmDissolveText()
      }
    })
  },

  confirmDissolveText() {
    const self = this
    wx.showModal({
      title: '输入确认文字',
      content: '请输入“解散摊位”四个字，确认你理解全部数据将永久删除。',
      editable: true,
      placeholderText: '解散摊位',
      confirmText: '下一步',
      confirmColor: '#E5484D',
      success(result) {
        if (!result.confirm) return
        if (String(result.content || '').trim() !== '解散摊位') {
          wx.showModal({
            title: '确认文字不正确',
            content: '必须完整输入“解散摊位”，本次操作已取消。',
            showCancel: false
          })
          return
        }
        self.finalizeDissolveConfirmation()
      }
    })
  },

  finalizeDissolveConfirmation() {
    const self = this
    wx.showModal({
      title: '最后确认',
      content:
        '解散后无法恢复。若存在未收赊账或有人正在亮码收款，系统会拒绝解散。确定永久解散当前摊位吗？',
      confirmText: '确认解散',
      cancelText: '返回',
      confirmColor: '#E5484D',
      success(result) {
        if (!result.confirm) return
        self.dissolveShop()
      }
    })
  },

  dissolveShop() {
    const self = this
    wx.showLoading({ title: '正在解散', mask: true })
    cloud
      .call('shop', { action: 'dissolveShop', confirmation: '解散摊位' })
      .then(() => {
        wx.hideLoading()
        sync.stop()
        sync.resetCursor()
        // 先清空多人版缓存，再回到原本独立的单人版数据。
        store.resetAll()
        cloud.setShopId('')
        auth.saveProfile({ role: '', nameIssue: '' })
        store.setMode('single')
        self.reload()
        self.refreshTeam()
        wx.showModal({
          title: '摊位已解散',
          content: '云端数据和全部成员关系已删除，当前设备已清除多人版缓存并返回单人版。',
          confirmText: '我知道了',
          showCancel: false,
          success() {
            wx.switchTab({ url: '/pages/mine/index' })
          }
        })
      })
      .catch((error) => {
        wx.hideLoading()
        if (appVersion.isHandledError(error)) return
        const blocked =
          error && (error.code === 'ACTIVE_PAYMENT' || error.code === 'UNSETTLED_CREDIT')
        wx.showModal({
          title: blocked ? '暂时不能解散' : '解散失败',
          content: String((error && error.message) || error || '请稍后重试'),
          showCancel: false
        })
      })
  },

  confirmLeaveShop() {
    const self = this
    wx.showModal({
      title: '退出这个摊位',
      content: '退出后会清除这台手机上的共享数据缓存；摊位云端数据不会删除。',
      confirmColor: '#E5484D',
      success(result) {
        if (!result.confirm) return
        cloud
          .call('shop', { action: 'leave' })
          .then(() => {
            sync.stop()
            sync.resetCursor()
            cloud.setShopId('')
            auth.saveProfile({ role: '', nameIssue: '' })
            store.resetAll()
            self.reload()
            self.refreshTeam()
            wx.showToast({ title: '已退出摊位', icon: 'none' })
          })
          .catch((error) => {
            if (appVersion.isHandledError(error)) return
            wx.showToast({ title: String((error && error.message) || error), icon: 'none' })
          })
      }
    })
  },

  /* ---------------------------- 导航 ---------------------------- */

  goProcurement() {
    wx.navigateTo({ url: '/pages/procurement/index' })
  },

  goSettings() {
    wx.navigateTo({ url: '/pages/settings/index' })
  },

  goHelp() {
    wx.navigateTo({ url: '/pages/help/index' })
  },

  goAbout() {
    wx.navigateTo({ url: '/pages/about/index' })
  }
})
