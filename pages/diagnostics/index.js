const diagnostics = require('../../core/diagnostics')
const diagnosticLog = require('../../core/diagnostic-log')
const store = require('../../core/store')
const auth = require('../../core/auth')
const cloud = require('../../core/cloud')

const STATUS_TEXT = { pass: '通过', warn: '提醒', fail: '异常', skip: '跳过' }

function decorateGroups(groups) {
  return (groups || []).map((group) => ({
    name: group.name,
    status: group.status,
    statusText: STATUS_TEXT[group.status],
    items: group.items.map((item) =>
      Object.assign({}, item, { statusText: STATUS_TEXT[item.status] })
    )
  }))
}

Page({
  data: {
    running: false,
    completed: 0,
    total: 0,
    progress: 0,
    currentName: '',
    groups: [],
    summary: { pass: 0, warn: 0, fail: 0, skip: 0, status: 'pass', title: '' },
    checkedAtText: '',
    modeLabel: '',
    scopeText: '',
    version: diagnostics.APP_VERSION,
    report: '',
    hasResult: false,
    exportingLog: false,
    auditRunning: false,
    auditText: '',
    canFullAudit: false
  },

  onLoad() {
    this.setData({ canFullAudit: store.getMode() === 'team' && auth.getProfile().role === 'owner' })
    this.runDiagnostics()
  },

  onUnload() {
    this._auditToken = (this._auditToken || 0) + 1
  },

  runFullAudit() {
    if (!this.data.canFullAudit || this.data.auditRunning) return
    const token = (this._auditToken || 0) + 1
    this._auditToken = token
    const counts = { scanned: 0, checked: 0, missing: 0, mismatched: 0 }
    const examples = []
    let cursor = null
    let through = 0
    this.setData({ auditRunning: true, auditText: '正在扫描云端全部成交订单…' })
    const next = () => cloud.call('checkout', {
      action: 'auditSalesPage', cursor, through: through || undefined
    }).then((page) => {
      if (token !== this._auditToken) return
      if (through && page.through !== through) throw new Error('对账范围发生变化，请重试')
      through = page.through
      counts.scanned += Number(page.scanned) || 0
      counts.checked += Number(page.checked) || 0
      counts.missing += (page.missing || []).length
      counts.mismatched += (page.mismatched || []).length
      ;(page.missing || []).concat(page.mismatched || []).forEach((id) => {
        if (examples.length < 10) examples.push(id)
      })
      this.setData({ auditText: '已扫描 ' + counts.scanned + ' 单，已核对 ' + counts.checked + ' 单库存流水…' })
      if (page.hasMore) {
        if (!page.cursor || (cursor && page.cursor.id === cursor.id && page.cursor.at === cursor.at)) {
          throw new Error('对账游标没有前进')
        }
        cursor = page.cursor
        return next()
      }
      const text = '全量对账完成：扫描 ' + counts.scanned + ' 笔成交订单，核对 ' +
        counts.checked + ' 笔扣库存订单；缺少流水 ' + counts.missing + ' 笔，商品或数量不一致 ' +
        counts.mismatched + ' 笔。' + (examples.length ? ' 涉及订单：' + examples.join('、') : '')
      this.setData({ auditRunning: false, auditText: text })
    })
    next().catch((error) => {
      if (token !== this._auditToken) return
      this.setData({ auditRunning: false, auditText: '对账未完成，结果不可作为全量结论：' +
        String((error && error.message) || error) })
    })
  },

  onPullDownRefresh() {
    if (this.data.running) {
      wx.stopPullDownRefresh()
      return
    }
    this.runDiagnostics(true)
  },

  runDiagnostics(fromPullDown) {
    if (this.data.running) return
    const pulled = fromPullDown === true
    this.setData({
      running: true,
      completed: 0,
      total: 0,
      progress: 0,
      currentName: '正在准备检查',
      groups: [],
      hasResult: false,
      report: '',
      scopeText: '',
      summary: { pass: 0, warn: 0, fail: 0, skip: 0, status: 'pass', title: '' }
    })

    diagnostics
      .run((progress) => {
        const percent = progress.total
          ? Math.round((progress.completed / progress.total) * 100)
          : 0
        this.setData({
          completed: progress.completed,
          total: progress.total,
          progress: percent,
          currentName: progress.result.name
        })
      })
      .then((result) => {
        this.setData({
          running: false,
          progress: 100,
          currentName: '检查完成',
          groups: decorateGroups(result.groups),
          summary: result.summary,
          checkedAtText: result.checkedAtText,
          modeLabel: result.modeLabel,
          scopeText: result.scopeText,
          version: result.version,
          report: result.report,
          hasResult: true
        })
        if (pulled) wx.stopPullDownRefresh()
      })
      .catch((error) => {
        this.setData({ running: false, currentName: '自检运行失败' })
        if (pulled) wx.stopPullDownRefresh()
        wx.showModal({
          title: '自检运行失败',
          content: String((error && error.message) || error || '未知错误'),
          showCancel: false
        })
      })
  },

  copyReport() {
    if (!this.data.report) return
    wx.setClipboardData({
      data: this.data.report,
      success() {
        wx.showToast({ title: '诊断报告已复制', icon: 'none' })
      }
    })
  },

  copyLocalLog(content) {
    if (typeof wx.setClipboardData !== 'function') {
      wx.showModal({ title: '复制失败', content: '当前微信环境不支持复制文本。', showCancel: false })
      return
    }
    wx.setClipboardData({
      data: content,
      success() { wx.showToast({ title: '本机日志已复制', icon: 'none' }) },
      fail() {
        wx.showModal({ title: '复制失败', content: '请稍后重试。', showCancel: false })
      }
    })
  },

  exportLocalLog() {
    if (this.data.exportingLog) return
    this.setData({ exportingLog: true })
    diagnosticLog.record('log_export')
    const result = diagnosticLog.exportFile(diagnostics.APP_VERSION)
    if (!result.ok || typeof wx.shareFileMessage !== 'function') {
      this.setData({ exportingLog: false })
      wx.showModal({
        title: result.ok ? '当前环境无法转发文件' : '日志文件导出失败',
        content: (result.error || '可改用复制文本。') + '，是否复制本机日志文本？',
        confirmText: '复制文本',
        success: (answer) => {
          if (answer.confirm) this.copyLocalLog(result.content)
        }
      })
      return
    }
    const shareFailed = () => {
      this.setData({ exportingLog: false })
      wx.showModal({
        title: '文件未转发',
        content: '日志文件已保存在本机。需要改为复制日志文本吗？',
        confirmText: '复制文本',
        success: (answer) => {
          if (answer.confirm) this.copyLocalLog(result.content)
        }
      })
    }
    try {
      wx.shareFileMessage({
        filePath: result.filePath,
        fileName: '摆摊收银台-本机排障日志.txt',
        complete: (response) => {
          if (response && response.errMsg && /:ok$/.test(response.errMsg)) {
            this.setData({ exportingLog: false })
            return
          }
          shareFailed()
        }
      })
    } catch (error) {
      shareFailed()
    }
  }
})
