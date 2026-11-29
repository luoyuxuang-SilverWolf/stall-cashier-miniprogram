const assert = require('assert')
const cloud = require('../core/cloud')
const auth = require('../core/auth')

async function run() {
  const originalWx = global.wx
  const originalPage = global.Page
  const originalCall = cloud.call
  const originalProfile = auth.getProfile
  const pagePath = require.resolve('../pages/orders/list')
  let definition
  let written
  let shared
  const modals = []
  const toasts = []
  global.Page = (page) => { definition = page }
  global.wx = {
    env: { USER_DATA_PATH: 'wxfile://user' },
    showToast(options) { toasts.push(options.title) },
    showModal(options) { modals.push(options) },
    getFileSystemManager() {
      return { writeFileSync(path, content, encoding) {
        written = { path, content, encoding }
      } }
    },
    shareFileMessage(options) {
      shared = options
      options.fail({ errMsg: 'shareFileMessage:fail unavailable' })
    }
  }
  auth.getProfile = () => ({ role: 'owner' })
  cloud.call = async (service, request) => {
    assert.strictEqual(service, 'report')
    assert.strictEqual(request.action, 'exportSummary')
    assert.strictEqual(request.section, 'overview')
    return { content: '指标,数值\r\n订单数,2\r\n', nextOffset: null, revision: 'rev1' }
  }
  try {
    delete require.cache[pagePath]
    require(pagePath)
    const page = Object.assign({}, definition, {
      data: Object.assign({}, definition.data, { analyticsState: 'ready' }),
      setData(patch) { Object.assign(this.data, patch) },
      isTeamMember() { return true },
      _analyticsRange: { from: Date.UTC(2026, 10, 5), to: Date.UTC(2026, 10, 6) }
    })
    await page.onExportSummary({ currentTarget: { dataset: { section: 'overview' } } })
    assert.strictEqual(written.encoding, 'utf8')
    assert(written.content.startsWith('\uFEFF指标,数值'))
    assert.strictEqual(shared, undefined, '文件生成后应由用户再次点击分享，避免异步请求后转发被微信拦截')
    assert.strictEqual(page.data.exportBusy, false)
    assert.strictEqual(page.data.exportFileReady, true)
    assert(page.data.exportText.includes('报表已生成'))
    assert.strictEqual(modals.length, 0)

    page.onShareExportFile()
    assert.strictEqual(shared.filePath, written.path)
    assert(page.data.exportText.includes('转发失败'))
    assert.strictEqual(modals.length, 1, '分享失败应明确提示，并保留本机文件')

    global.wx.shareFileMessage = (options) => {
      shared = options
      options.success({ errMsg: 'shareFileMessage:ok' })
    }
    page.onShareExportFile()
    assert(page.data.exportText.includes('已转发'))
    assert.strictEqual(modals.length, 1)

    page.isTeamMember = () => false
    await page.onExportSummary({ currentTarget: { dataset: { section: 'overview' } } })
    assert(toasts.includes('只有多人模式店长可导出'))
  } finally {
    cloud.call = originalCall
    auth.getProfile = originalProfile
    global.wx = originalWx
    global.Page = originalPage
    delete require.cache[pagePath]
  }
}

module.exports = { run }
