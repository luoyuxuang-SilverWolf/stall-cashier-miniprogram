const store = require('./core/store')
const cloud = require('./core/cloud')
const sync = require('./core/sync')
const auth = require('./core/auth')
const appVersion = require('./core/app-version')
const diagnosticLog = require('./core/diagnostic-log')

App({
  globalData: {
    ready: false
  },

  onLaunch() {
    try {
      store.init()
      this.globalData.ready = true
    } catch (e) {
      diagnosticLog.record('app_init_error', { code: (e && e.code) || 'UNKNOWN' })
      console.error('[app] init failed', e)
    }

    // 云端只在多人版启用；单人版完全本地，不受影响
    this.startTeamSession()
  },

  onShow() {
    this.startTeamSession()
  },

  onHide() {
    sync.stop()
  },

  onError(err) {
    diagnosticLog.record('app_error', { code: 'UNCAUGHT' })
    console.error('[app] error', err)
  },

  onUnhandledRejection(res) {
    diagnosticLog.record('app_rejection', {
      code: (res && res.reason && res.reason.code) || 'UNHANDLED'
    })
    console.error('[app] unhandled rejection', res && res.reason)
  },

  startTeamSession() {
    if (
      store.getMode() !== 'team' ||
      !cloud.enabled() ||
      !cloud.getShopId() ||
      this._teamNameChecking
    ) {
      return
    }

    if (appVersion.guardTeamEntry()) return

    cloud.init()
    this._teamNameChecking = true
    const task = cloud.call('shop', { action: 'info' })
    task.then(
      (info) => {
        this._teamNameChecking = false
        const me = info && info.me
        if (!me) {
          sync.start()
          return
        }
        if (me.nameIssue) {
          auth.saveProfile({ name: '', role: '', nameIssue: me.nameIssue })
          sync.stop()
          store.setMode('single')
          this.showNameBlocked(me.nameIssue)
          return
        }
        auth.saveProfile({
          name: me.name || auth.getProfile().name,
          avatar: me.avatar || auth.getProfile().avatar,
          role: me.role || auth.getProfile().role,
          nameIssue: ''
        })
        sync.start()
      },
      (error) => {
        this._teamNameChecking = false
        if (appVersion.isHandledError(error)) return
        // 网络恢复后 sync 会继续重试；云端仍会拦截已标记的重名称呼。
        sync.start()
      }
    )
  },

  showNameBlocked(issue) {
    if (this._shownNameBlocked === issue) return
    this._shownNameBlocked = issue
    setTimeout(() => {
      wx.showModal({
        title: '称呼重复，已退出多人版',
        content: issue + '。修改为唯一称呼并重新登录后，才能再次进入多人收银模式。',
        confirmText: '去修改',
        showCancel: false,
        success() {
          const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
          const current = pages.length ? pages[pages.length - 1].route : ''
          if (current !== 'pages/login/index') {
            wx.navigateTo({ url: '/pages/login/index' })
          }
        }
      })
    }, 100)
  }
})
