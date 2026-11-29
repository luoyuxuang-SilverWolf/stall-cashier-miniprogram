const auth = require('../../core/auth')
const cloud = require('../../core/cloud')
const memberName = require('../../core/member-name')
const store = require('../../core/store')
const sync = require('../../core/sync')

Page({
  data: {
    nick: '',
    avatar: '',
    avatarChar: '摆',
    isEdit: false,
    saving: false,
    hint: ''
  },

  onLoad() {
    const p = auth.getProfile()
    this._nick = p.name
    this.setData({
      nick: p.name,
      avatar: p.avatar,
      avatarChar: p.name ? p.name.slice(0, 1) : '摆',
      isEdit: !!p.name
    })

    // 如果云端已经有成员记录，把称呼和头像拉回来
    if (cloud.enabled() && cloud.getShopId()) {
      const self = this
      cloud
        .call('shop', { action: 'info' })
        .then((info) => {
          if (!info || !info.me || !info.me.name) return
          self._nick = info.me.name
          self.setData({
            nick: info.me.name,
            avatar: info.me.avatar || p.avatar,
            hint: info.me.nameIssue || ''
          })
          if (info.me.nameIssue) {
            auth.saveProfile({ name: '', role: '', nameIssue: info.me.nameIssue })
            sync.stop()
            if (store.getMode() === 'team') store.setMode('single')
          }
        })
        .catch(() => {})
    }
  },

  onChooseAvatar(e) {
    this._avatarTemp = e.detail.avatarUrl
    this.setData({ avatar: e.detail.avatarUrl })
  },

  onNickInput(e) {
    // 不回写 data，避免中文输入法被打断
    this._nick = e.detail.value
  },

  onSave() {
    if (this.data.saving) return

    const checked = memberName.validate(
      this._nick === undefined ? this.data.nick : this._nick
    )
    if (!checked.ok) {
      wx.showToast({ title: checked.message, icon: 'none' })
      return
    }
    const nick = checked.name

    const self = this
    this.setData({ saving: true, hint: '' })

    const finish = (avatar) => {
      const back = () => {
        const pages = getCurrentPages()
        if (pages.length > 1) wx.navigateBack()
        else wx.switchTab({ url: '/pages/mine/index' })
      }

      const saved = (info) => {
        const me = (info && info.me) || {}
        auth.saveProfile({
          name: nick,
          avatar,
          role: me.role || auth.getProfile().role,
          nameIssue: ''
        })
        if (store.getMode() === 'team' && cloud.getShopId()) sync.start()
        back()
      }

      if (cloud.enabled() && cloud.getShopId()) {
        cloud
          .call('shop', { action: 'updateMe', nick, avatar })
          .then((info) => saved(info))
          .catch((error) => {
            self.setData({ saving: false, hint: String((error && error.message) || error) })
            wx.showModal({
              title: '称呼保存失败',
              content: String((error && error.message) || error),
              showCancel: false
            })
          })
      } else {
        saved(null)
      }
    }

    if (this._avatarTemp) {
      this.setData({ hint: '头像上传中…' })
      auth
        .uploadAvatar(this._avatarTemp)
        .then((fileID) => finish(fileID))
        .catch(() => {
          this.setData({ hint: '头像上传失败，先不换头像' })
          finish(this.data.avatar)
        })
    } else {
      finish(this.data.avatar)
    }
  }
})
