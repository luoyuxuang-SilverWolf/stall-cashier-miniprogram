Page({
  data: {
    tab: 'help'
  },

  onTab(e) {
    this.setData({ tab: e.currentTarget.dataset.tab })
  },

  copyTemplate() {
    wx.setClipboardData({
      data: '【问题描述】\n\n【单人版/多人版】\n\n【怎么操作才会出现】\n\n【期望的结果】\n\n【小程序自检异常项】\n\n【手机型号】\n',
      success() {
        wx.showToast({ title: '模板已复制，粘到反馈里就行', icon: 'none' })
      }
    })
  }
})
