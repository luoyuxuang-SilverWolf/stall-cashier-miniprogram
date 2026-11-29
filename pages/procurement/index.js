const procurement = require('../../core/procurement')
const money = require('../../core/money')

const STATUS = { candidate: '待选', selected: '已选', rejected: '放弃' }

function showError(error) {
  wx.showModal({ title: '操作失败', content: String(error && (error.message || error.errMsg) || error), showCancel: false })
}

Page({
  data: { rows: [], filter: 'all' },
  onShow() { this.refresh() },
  onPullDownRefresh() { this.refresh(); wx.stopPullDownRefresh() },
  refresh() {
    try {
      const filter = this.data.filter
      const rows = procurement.load().candidates
        .filter((item) => filter === 'all' || item.status === filter)
        .map((item) => {
          const best = procurement.bestQuote(item)
          return {
            id: item.id, name: item.name, spec: item.spec, category: item.category,
            decision: item.decision, quoteCount: item.quotes.length,
            statusText: STATUS[item.status],
            unitCostText: best ? '¥' + money.format(best.result.unitCost) : '—',
            priceText: item.targetPrice === null ? '—' : '¥' + money.format(item.targetPrice),
            marginText: best && best.result.margin !== null ? best.result.margin + '%' : '—'
          }
        })
      this.setData({ rows })
    } catch (error) { showError(error) }
  },
  setFilter(event) { this.setData({ filter: event.currentTarget.dataset.value }); this.refresh() },
  addCandidate() { wx.navigateTo({ url: '/pages/procurement/edit' }) },
  openCandidate(event) { wx.navigateTo({ url: '/pages/procurement/edit?id=' + encodeURIComponent(event.currentTarget.dataset.id) }) },
  goCompare() { wx.navigateTo({ url: '/pages/procurement/compare' }) },
  exportBackup() {
    try {
      if (!wx.env || !wx.env.USER_DATA_PATH || !wx.getFileSystemManager || !wx.shareFileMessage) {
        throw new Error('当前微信版本暂不支持文件导出')
      }
      const fileName = '摆摊采购备份-' + Date.now() + '.json'
      const filePath = wx.env.USER_DATA_PATH + '/' + fileName
      wx.getFileSystemManager().writeFileSync(filePath, procurement.exportText(), 'utf8')
      wx.shareFileMessage({ filePath, fileName, fail: showError })
    } catch (error) { showError(error) }
  },
  importBackup() {
    if (!wx.chooseMessageFile || !wx.getFileSystemManager) {
      showError(new Error('当前微信版本暂不支持文件导入'))
      return
    }
    wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['json'],
      success: (result) => {
        try {
          const file = result.tempFiles && result.tempFiles[0]
          if (!file || file.size > 1500000) throw new Error('备份文件过大或格式不正确')
          const content = wx.getFileSystemManager().readFileSync(file.path, 'utf8')
          // 先完整校验，确认后再覆盖。
          const parsed = procurement.inspectImportText(content)
          wx.showModal({
            title: '覆盖本机采购草稿？',
            content: '将用备份中的 ' + parsed.candidates.length + ' 个候选品替换本机所有采购草稿。仓库和订单不受影响。',
            confirmText: '确认导入',
            success: (choice) => {
              if (!choice.confirm) return
              try { procurement.importText(content); this.refresh(); wx.showToast({ title: '导入成功' }) }
              catch (error) { showError(error) }
            }
          })
        } catch (error) { showError(error) }
      },
      fail: (error) => { if (!String(error && error.errMsg || '').includes('cancel')) showError(error) }
    })
  },
  clearAll() {
    wx.showModal({
      title: '清空本机采购草稿？',
      content: '所有候选品、报价和选品结论会删除，无法恢复。建议先导出备份。仓库、商品和订单不受影响。',
      confirmText: '确认清空', confirmColor: '#E5484D',
      success: (result) => {
        if (!result.confirm) return
        try { procurement.clear(); this.refresh(); wx.showToast({ title: '已清空' }) }
        catch (error) { showError(error) }
      }
    })
  }
})
