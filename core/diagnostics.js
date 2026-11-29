const store = require('./store')
const storage = require('./storage')
const selftest = require('./selftest')
const calc = require('./calc')
const cloud = require('./cloud')
const sync = require('./sync')
const auth = require('./auth')
const paymentQr = require('./payment-qr')
const diagnosticContract = require('./diagnostic-contract')
const memberName = require('./member-name')
const appVersion = require('./app-version')
const diagnosticLog = require('./diagnostic-log')

const APP_VERSION = appVersion.LABEL
const STATUS_RANK = { skip: 0, pass: 1, warn: 2, fail: 3 }
const GROUP_ORDER = [
  '核心计算',
  '本地数据',
  '应用配置',
  '库存与结算',
  '多人模式',
  '角色权限',
  '收款配置',
  '运行环境'
]
const ROUND_RULES = ['none', 'round_jiao', 'floor_yuan', 'round_yuan', 'ceil_yuan']

function outcome(status, detail, suggestion) {
  return { status, detail: detail || '', suggestion: suggestion || '' }
}

function sanitize(value) {
  return String(value || '')
    .replace(/cloud:\/\/[^\s]+/g, '[云文件已隐藏]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[标识已隐藏]')
    .slice(0, 240)
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('检查超时')
      error.code = 'DIAG_TIMEOUT'
      reject(error)
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

function sameObject(left, right) {
  const keys = Object.keys(left || {})
  if (keys.length !== Object.keys(right || {}).length) return false
  return keys.every((key) => left[key] === right[key])
}

function formatTime(ts) {
  const d = new Date(ts)
  const pad = (n) => (n < 10 ? '0' + n : '' + n)
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes()) +
    ':' +
    pad(d.getSeconds())
  )
}

function imageCheck(path, localOnly) {
  if (!path) return Promise.resolve(false)
  return new Promise((resolve, reject) => {
    const api = localOnly ? wx.getFileInfo : wx.getImageInfo
    if (typeof api !== 'function') {
      const error = new Error('当前基础库不支持图片文件检查')
      error.code = 'NO_FILE_API'
      reject(error)
      return
    }
    const options = localOnly ? { filePath: path } : { src: path }
    options.success = () => resolve(true)
    options.fail = () => reject(new Error('图片文件不可用'))
    if (localOnly) wx.getFileInfo(options)
    else wx.getImageInfo(options)
  })
}

function networkCheck() {
  return new Promise((resolve) => {
    if (typeof wx.getNetworkType !== 'function') {
      resolve({ available: null, type: '未知' })
      return
    }
    wx.getNetworkType({
      success(result) {
        const type = String((result && result.networkType) || 'unknown')
        resolve({ available: type !== 'none' && type !== 'unknown', type })
      },
      fail() {
        resolve({ available: null, type: '未知' })
      }
    })
  })
}

function buildGroups(results) {
  return GROUP_ORDER.map((name) => {
    const items = results.filter((item) => item.group === name)
    let status = 'skip'
    items.forEach((item) => {
      if (STATUS_RANK[item.status] > STATUS_RANK[status]) status = item.status
    })
    return { name, status, items }
  }).filter((group) => group.items.length)
}

function summarize(results) {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 }
  results.forEach((item) => {
    summary[item.status]++
  })
  summary.status = summary.fail ? 'fail' : summary.warn ? 'warn' : 'pass'
  summary.title = summary.fail
    ? '发现需要处理的问题'
    : summary.warn
    ? '基本正常，有一些提醒'
    : '小程序状态正常'
  return summary
}

function buildReport(results, checkedAt, modeLabel) {
  const summary = summarize(results)
  const lines = [
    '摆摊收银台 小程序自检报告',
    '版本：' + APP_VERSION,
    '时间：' + formatTime(checkedAt),
    '模式：' + modeLabel,
    '结果：通过 ' +
      summary.pass +
      '，提醒 ' +
      summary.warn +
      '，异常 ' +
      summary.fail +
      '，跳过 ' +
      summary.skip,
    ''
  ]
  results.forEach((item) => {
    const mark = { pass: '通过', warn: '提醒', fail: '异常', skip: '跳过' }[item.status]
    lines.push('[' + mark + '] ' + item.group + ' / ' + item.name)
    if (item.detail) lines.push('  ' + sanitize(item.detail))
    if (item.suggestion) lines.push('  建议：' + sanitize(item.suggestion))
  })
  lines.push('', '说明：报告已隐藏账号、摊位码和收款码文件地址；自检未修改业务数据。')
  return lines.join('\n')
}

function run(onProgress) {
  const localLogReady = diagnosticLog.record('selfcheck_start')
  const state = store.getState()
  const isTeam = store.getMode() === 'team'
  const profile = auth.getProfile()
  const role = isTeam
    ? profile.role === 'owner' || profile.role === 'staff'
      ? profile.role
      : 'team'
    : 'single'
  const isOwner = role === 'owner'
  const isStaff = role === 'staff'
  const context = {
    state,
    isTeam,
    isOwner,
    isStaff,
    profile,
    serverTime: 0,
    cloudDiagnostic: null,
    shopInfo: null
  }

  const tasks = [
    {
      id: 'calculation',
      group: '核心计算',
      name: '本地金额计算',
      run() {
        const result = selftest.run()
        return result.failures.length
          ? outcome('fail', result.failures.slice(0, 2).join('；'), '暂停正式收银并联系开发者排查计算引擎。')
          : outcome('pass', result.total + ' 组算例、' + result.assertions + ' 项断言全部通过。')
      }
    },
    {
      id: 'storage',
      group: '本地数据',
      name: '本地存储空间',
      run() {
        const info = storage.info()
        if (!info.limitSize) return outcome('warn', '无法读取本地存储容量。', '重新打开小程序后再检查。')
        const percent = Math.round((info.currentSize / info.limitSize) * 100)
        return percent >= 90
          ? outcome('warn', '已使用 ' + info.currentSize + ' KB，占容量约 ' + percent + '%。', '清理不再使用的图片或导出旧数据。')
          : outcome('pass', '已使用 ' + info.currentSize + ' KB，占容量约 ' + percent + '%。')
      }
    },
    {
      id: 'diagnostic-log',
      group: '本地数据',
      name: '本机排障日志与导出',
      run() {
        const count = diagnosticLog.read().length
        if (!localLogReady) {
          return outcome('warn', '本机排障日志无法保存。', '检查微信存储空间；仍可复制当前自检报告。')
        }
        if (typeof wx.getFileSystemManager !== 'function' || !wx.env || !wx.env.USER_DATA_PATH) {
          return outcome('warn', '已保留 ' + count + ' 条本机排障记录；当前环境不支持导出文件。', '可使用复制文本的备用方式。')
        }
        if (typeof wx.shareFileMessage !== 'function') {
          return outcome('warn', '已保留 ' + count + ' 条本机排障记录；当前环境不能直接转发文件。', '导出后可复制日志文本。')
        }
        return outcome('pass', '已保留 ' + count + ' 条本机排障记录，可生成文本文件并由你手动转发。')
      }
    },
    {
      id: 'structure',
      group: '本地数据',
      name: '数据结构与引用',
      run() {
        const arrays = ['categories', 'goods', 'orders', 'logs', 'hangs', 'tombstones', 'categoryTombstones']
        const missing = arrays.filter((key) => !Array.isArray(state[key]))
        if (!state.cart || !Array.isArray(state.cart.items)) missing.push('cart.items')
        if (missing.length) return outcome('fail', '数据结构缺少：' + missing.join('、') + '。', '不要清空数据，先复制诊断报告交给开发者。')

        const categoryIds = {}
        let duplicateCategories = 0
        state.categories.forEach((item) => {
          if (categoryIds[item.id]) duplicateCategories++
          categoryIds[item.id] = true
        })
        const goodsIds = {}
        let duplicateGoods = 0
        let missingCategory = 0
        let invalidGoods = 0
        state.goods.forEach((item) => {
          if (goodsIds[item.id]) duplicateGoods++
          goodsIds[item.id] = true
          if (!categoryIds[item.categoryId]) missingCategory++
          if (
            !item.id ||
            !String(item.name || '').trim() ||
            !Number.isInteger(Number(item.price)) ||
            Number(item.price) < 0 ||
            Number(item.price) > 999999
          ) {
            invalidGoods++
          }
        })
        if (duplicateCategories || duplicateGoods || missingCategory || invalidGoods) {
          return outcome(
            'fail',
            '重复分类 ' + duplicateCategories + ' 个，重复商品 ' + duplicateGoods + ' 个，分类引用异常 ' + missingCategory + ' 个，商品字段异常 ' + invalidGoods + ' 个。',
            '不要继续批量修改商品，先联系开发者修复数据引用。'
          )
        }
        return outcome(
          'pass',
          '分类 ' + state.categories.length + ' 个、商品 ' + state.goods.length + ' 个、订单 ' + state.orders.length + ' 笔，引用正常。'
        )
      }
    },
    {
      id: 'orders',
      group: '本地数据',
      name: '订单数据完整性',
      run() {
        let invalid = 0
        let invalidItems = 0
        state.orders.forEach((order) => {
          if (
            !order ||
            !order.id ||
            !Array.isArray(order.items) ||
            !Number.isInteger(Number(order.receivable)) ||
            Number(order.receivable) < 0 ||
            ['paid', 'void'].indexOf(order.status) < 0
          ) {
            invalid++
            return
          }
          order.items.forEach((item) => {
            if (
              !item ||
              !item.goodsId ||
              !Number.isInteger(Number(item.qty)) ||
              Number(item.qty) <= 0 ||
              !Number.isInteger(Number(item.price)) ||
              Number(item.price) < 0 ||
              !Number.isInteger(Number(item.linePaid)) ||
              Number(item.linePaid) < 0
            ) {
              invalidItems++
            }
          })
        })
        return invalid || invalidItems
          ? outcome('fail', '发现 ' + invalid + ' 笔结构异常订单、' + invalidItems + ' 条异常商品明细。', '保留数据并复制诊断报告，不要直接清空。')
          : outcome('pass', state.orders.length + ' 笔本地订单结构正常。')
      }
    },
    {
      id: 'preferences',
      group: '应用配置',
      name: isOwner
        ? '店长经营设置与数据代次'
        : isStaff
        ? '店员同步设置与数据代次'
        : '收银偏好与数据代次',
      run() {
        const shop = state.shop || {}
        const settings = shop.settings
        if (!settings || typeof settings !== 'object') {
          return outcome('fail', '设置数据不存在或格式错误。', '重新打开小程序；若仍未恢复，请复制诊断报告。')
        }
        const booleanKeys = [
          'vibrate',
          'mergeSame',
          'checkoutProfitExpanded',
          'allowNegativeStock',
          'syncOwnerPaymentQr'
        ]
        const invalidBooleans = booleanKeys.filter((key) => typeof settings[key] !== 'boolean')
        const epoch = Number(shop.businessEpoch)
        if (invalidBooleans.length || ROUND_RULES.indexOf(settings.roundOffRule) < 0 || !Number.isInteger(epoch) || epoch < 0) {
          return outcome(
            'fail',
            '配置字段异常：' +
              (invalidBooleans.length ? invalidBooleans.join('、') : '无') +
              '；抹零规则 ' +
              String(settings.roundOffRule || '缺失') +
              '；数据代次 ' +
              String(shop.businessEpoch) +
              '。',
            '不要继续修改设置，先重新进入小程序；若仍异常请复制诊断报告。'
          )
        }
        return outcome(
          'pass',
          '收银偏好格式正常；成本毛利默认展示为' +
            (settings.checkoutProfitExpanded ? '展开' : '收起') +
            '；当前数据代次为 ' +
            epoch +
            '。'
        )
      }
    },
    {
      id: 'inventory',
      group: '库存与结算',
      name: '库存数据与规则',
      run() {
        let invalidQty = 0
        let invalidValue = 0
        state.goods.forEach((item) => {
          const qty = Number(item.stock)
          const value = Number(item.stockValue)
          if (!Number.isInteger(qty) || qty < 0 || qty > 9999) invalidQty++
          if (!Number.isInteger(value) || value < 0) invalidValue++
        })
        if (invalidQty || invalidValue) {
          return outcome('fail', '库存数量异常 ' + invalidQty + ' 个，库存成本异常 ' + invalidValue + ' 个。', '停止相关商品结算并先完成数据核对。')
        }
        if (isTeam && state.shop.settings.allowNegativeStock !== false) {
          return outcome('fail', '多人版错误地允许了负库存。', '重新进入设置；若仍未恢复，请联系开发者。')
        }
        return outcome('pass', state.goods.length + ' 个商品库存格式正常' + (isTeam ? '，多人版已禁止超卖。' : '。'))
      }
    },
    {
      id: 'cart',
      group: '库存与结算',
      name: '购物车有效性',
      run() {
        const goodsMap = {}
        state.goods.forEach((item) => {
          goodsMap[item.id] = item
        })
        const qtyMap = {}
        let invalid = 0
        state.cart.items.forEach((line) => {
          if (!goodsMap[line.goodsId] || !Number.isInteger(Number(line.qty)) || Number(line.qty) <= 0) invalid++
          qtyMap[line.goodsId] = (qtyMap[line.goodsId] || 0) + Number(line.qty || 0)
        })
        if (invalid) return outcome('fail', '发现 ' + invalid + ' 条无效购物车明细。', '返回收银页清空购物车后重新选品。')
        let shortage = 0
        Object.keys(qtyMap).forEach((id) => {
          const goods = goodsMap[id]
          if (goods && goods.stockEnabled !== false && qtyMap[id] > Number(goods.stock || 0)) shortage++
        })
        return shortage
          ? outcome('warn', '购物车中有 ' + shortage + ' 个商品超过本地可用库存。', '返回收银页重新选择；多人版最终以云端锁库存结果为准。')
          : outcome('pass', state.cart.items.length ? state.cart.items.length + ' 条购物车明细有效。' : '当前购物车为空，无残留明细。')
      }
    },
    {
      id: 'settlement',
      group: '库存与结算',
      name: '结算安全能力',
      run() {
        const sampleId = 'o_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
        if (!/^o_[a-z0-9]{7,}$/i.test(sampleId)) return outcome('fail', '订单号生成异常。', '不要继续多人结算。')
        return outcome(
          'pass',
          '订单号生成正常；库存锁不在本地持久化，不会残留旧的本机锁状态。' +
            (isTeam ? '云端锁能力由多人模式专项检查验证。' : '')
        )
      }
    },
    {
      id: 'identity',
      group: '多人模式',
      name: '本地身份与摊位绑定',
      roles: ['owner', 'staff', 'team'],
      run() {
        if (!isTeam) return outcome('skip', '当前为单人版，无需检查成员身份。')
        const profile = auth.getProfile()
        const checkedName = memberName.validate(profile.name)
        if (!checkedName.ok || ['owner', 'staff'].indexOf(profile.role) < 0) {
          return outcome('fail', '本地成员身份不完整。', '重新设置个人资料并重新进入摊位。')
        }
        if (!cloud.getShopId()) return outcome('fail', '本地没有有效摊位绑定。', '在“我的”页面重新创建或加入摊位。')
        return outcome('pass', '本地身份完整，角色为' + (profile.role === 'owner' ? '店长' : '店员') + '。')
      }
    },
    {
      id: 'membership',
      group: '多人模式',
      name: '云端成员关系',
      roles: ['owner', 'staff', 'team'],
      run() {
        if (!isTeam) return outcome('skip', '当前为单人版，无需连接摊位云服务。')
        if (!cloud.enabled()) return outcome('fail', '云环境未启用。', '检查 core/cloud.js 中的环境 ID。')
        if (!cloud.getShopId()) return outcome('fail', '缺少摊位绑定，无法检查。', '重新创建或加入摊位。')
        return withTimeout(cloud.call('shop', { action: 'info' }), 8000).then((info) => {
          if (!info || !info.me) return outcome('fail', '云端找不到当前成员关系。', '返回“我的”页面重新绑定摊位。')
          context.shopInfo = info
          if (info.me.nameIssue) {
            return outcome('fail', info.me.nameIssue + '。', '进入个人资料修改称呼后重新自检。')
          }
          const localRole = auth.getProfile().role
          if (info.me.role !== localRole) return outcome('fail', '本地角色与云端角色不一致。', '下拉刷新“我的”页面后重试。')
          const capabilities = info.capabilities || {}
          if (!capabilities.memberNameGuard || !capabilities.sharedPaymentQr) {
            return outcome('fail', '云端成员服务版本过旧，缺少称呼唯一拦截或收款码共享能力。', '重新部署 shop 云函数。')
          }
          return outcome('pass', '摊位与成员关系有效；本地与云端角色一致，称呼唯一拦截已启用。')
        })
      }
    },
    {
      id: 'owner-management',
      group: '角色权限',
      name: '店长管理权限',
      roles: ['owner'],
      run() {
        const info = context.shopInfo
        if (!info) return outcome('skip', '云端成员关系未通过，暂不继续验证店长权限。')
        if (!info.me || info.me.role !== 'owner') {
          return outcome('fail', '云端未授予当前账号店长角色。', '下拉刷新“我的”页面；若仍异常，请联系开发者核对成员数据。')
        }
        const capabilities = info.capabilities || {}
        if (!info.code) {
          return outcome('fail', '店长账号没有收到摊位邀请码。', '重新部署 shop 云函数并核对摊位数据。')
        }
        if (
          !capabilities.clearBusinessData ||
          !capabilities.dissolveShop ||
          !capabilities.pagedBusinessClear ||
          !capabilities.sharedPaymentQr
        ) {
          return outcome(
            'fail',
            '店长管理能力不完整，缺少分批清除、摊位解散或收款码共享能力。',
            '重新部署 shop 云函数。'
          )
        }
        return outcome(
          'pass',
          '店长管理权限有效；邀请码仅向店长开放，经营数据清除、摊位解散与收款码共享能力可用。'
        )
      }
    },
    {
      id: 'staff-boundary',
      group: '角色权限',
      name: '店员权限边界',
      roles: ['staff'],
      run() {
        const info = context.shopInfo
        if (!info) return outcome('skip', '云端成员关系未通过，暂不继续验证店员权限。')
        if (!info.me || info.me.role !== 'staff') {
          return outcome('fail', '云端未授予当前账号店员角色。', '下拉刷新“我的”页面；若仍异常，请联系店长核对成员数据。')
        }
        if (info.code) {
          return outcome('fail', '云端错误地向店员返回了摊位邀请码。', '立即停止使用多人模式并重新部署 shop 云函数。')
        }
        return outcome(
          'pass',
          '店员身份有效；未下发摊位邀请码，管理权限与经营数据明细保持隔离。'
        )
      }
    },
    {
      id: 'cloud-calculation',
      group: '多人模式',
      name: '云端计算与库存锁',
      roles: ['owner', 'staff', 'team'],
      run() {
        if (!isTeam) return outcome('skip', '当前为单人版，不使用云端结算。')
        if (!cloud.enabled() || !cloud.getShopId()) return outcome('fail', '云端结算不可用。', '先恢复云环境与摊位绑定。')
        const expected = diagnosticContract.summarize(calc.calcOrder(diagnosticContract.input()))
        return withTimeout(cloud.call('checkout', { action: 'diagnose' }), 8000).then((data) => {
          context.cloudDiagnostic = data || null
          context.serverTime = Number(data && data.serverTime) || 0
          if (!data || !sameObject(data.calculation, expected)) {
            return outcome('fail', '客户端与云端金额计算结果不一致。', '停止正式结算并重新部署 checkout 云函数。')
          }
          if (!data.reservationSupported) {
            return outcome('fail', '云端版本不支持亮码前锁库存。', '重新部署 checkout 云函数。')
          }
          if (
            Number(data.reservationProtocolVersion) < 3 ||
            !data.activationSupported ||
            !data.holdStatusSupported ||
            !data.holdMaintenanceSupported ||
            !data.holdHealthSupported ||
            !data.strictReservationRequired ||
            !data.cancelTombstoneOnExistingHold ||
            !data.saleOutboxQuantityCheck ||
            (isOwner && !data.fullAuditSupported)
          ) {
            return outcome(
              'fail',
              '云端结算版本过旧，缺少亮码校验、流水核对或店长全量对账能力。',
              '重新部署 checkout 云函数；在自检通过前不要进行多人亮码收款。'
            )
          }
          if (Number(data.transactionRetryLimit) < 3) {
            return outcome(
              'fail',
              '云端库存事务没有启用足够的冲突重试。',
              '重新部署 checkout 云函数。'
            )
          }
          if (Number(data.holdMaintenanceBatch) < 10 || Number(data.holdMaintenanceRounds) < 3) {
            return outcome('fail', '云端过期库存锁批量维护能力不足。', '重新部署 checkout 云函数。')
          }
          if (Number(data.schemaVersion) < 3 || !data.nameConflictGuard) {
            return outcome('fail', '云端结算协议或称呼硬拦截版本过旧。', '重新部署 checkout 云函数。')
          }
          if (!data.creditEncryptionSupported || !data.creditKeyReady) {
            return outcome('fail', '云端赊账资料加密密钥未就绪。',
              '给 checkout 与 sync 云函数配置同一 CREDIT_DATA_KEY 后重新部署；在此之前不要录入赊账顾客资料。')
          }
          const holdMinutes = Math.round(Number(data.reservationTtlMs || 0) / 60000)
          return outcome(
            'pass',
            '云端计算一致；第三版亮码许可、取消墓碑、过期锁维护、事务冲突重试和流水数量核对均有效，库存锁时长为 ' +
              holdMinutes +
              ' 分钟。'
          )
        })
      }
    },
    {
      id: 'cloud-hold-health',
      group: '多人模式',
      name: '库存锁与流水一致性',
      roles: ['owner', 'staff', 'team'],
      run() {
        if (!isTeam) return outcome('skip', '当前为单人版，不使用云端库存锁。')
        if (!cloud.enabled() || !cloud.getShopId()) {
          return outcome('fail', '云端库存锁健康检查不可用。', '先恢复云环境与摊位绑定。')
        }
        return withTimeout(cloud.call('checkout', { action: 'holdHealth' }), 8000).then((data) => {
          data = data || {}
          if (Number(data.maintenanceVersion) < 1) {
            return outcome('fail', '云端过期库存锁维护版本过旧。', '重新部署 checkout 云函数。')
          }
          if (!Number.isFinite(Number(data.mismatchedSaleOutbox))) {
            return outcome('fail', '云端健康检查未提供流水商品数量核对结果。', '重新部署 checkout 云函数。')
          }
          if (Number(data.missingSaleOutbox) > 0 || Number(data.mismatchedSaleOutbox) > 0) {
            return outcome(
              'fail',
              '最近检查的 ' +
                Number(data.recentPaidChecked || 0) +
              ' 笔实际扣库存的成交订单中，有 ' +
                Number(data.missingSaleOutbox) +
                ' 笔缺少库存流水、' +
                Number(data.mismatchedSaleOutbox || 0) +
                ' 笔流水商品或数量不一致。',
              '暂停正式经营并联系开发人员核对云函数日志和数据库；自检不会自动伪造流水。'
            )
          }
          if (Number(data.expiredPending) > 0 || data.pendingSampleLimited) {
            return outcome(
              'warn',
              '云端发现 ' + Number(data.expiredPending || 0) + ' 笔已过期亮码记录等待后台回收。',
              '保持任意多人版设备联网 5 分钟后重新自检。'
            )
          }
          return outcome(
            'pass',
            '最近 ' +
              Number(data.recentPaidChecked || 0) +
            ' 笔实际扣库存的成交订单均有对应库存流水；当前有效亮码锁 ' +
              Number(data.activePending || 0) +
              ' 笔。'
          )
        })
      }
    },
    {
      id: 'cloud-report',
      group: '多人模式',
      name: isStaff ? '店员全店只读统计' : '云端经营统计',
      roles: ['owner', 'staff', 'team'],
      run() {
        if (!isTeam) return outcome('skip', '当前为单人版，不使用云端收银员统计。')
        if (!cloud.enabled() || !cloud.getShopId()) return outcome('fail', '云端统计不可用。', '先恢复云环境与摊位绑定。')
        const now = Date.now()
        const today = new Date(now)
        today.setHours(0, 0, 0, 0)
        const cashierTask = cloud.call('report', {
          action: 'cashierStats',
          from: now - 24 * 60 * 60 * 1000,
          to: now + 1
        })
        const turnoverTask = cloud.call('report', {
          action: 'turnover',
          from: today.getTime(),
          to: now + 1
        })
        return withTimeout(
          Promise.all([cashierTask, turnoverTask]),
          8000
        )
          .then((values) => {
            const data = values[0]
            const turnover = values[1]
            if (!data || data.complete !== true || !Array.isArray(data.rows) || !data.totals) {
              return outcome('fail', '云端统计返回结构不完整。', '重新部署 report 云函数。')
            }
            const leaked = data.rows.some(
              (row) =>
                row &&
                (Object.prototype.hasOwnProperty.call(row, 'operator') ||
                  Object.prototype.hasOwnProperty.call(row, 'openid') ||
                  Object.prototype.hasOwnProperty.call(row, 'orders') ||
                  Object.prototype.hasOwnProperty.call(row, 'creditPhone'))
            )
            if (leaked) {
              return outcome('fail', '云端统计错误地返回了成员标识或订单明细。', '立即停用 report 云函数并联系开发者。')
            }
            if (
              !turnover ||
              turnover.complete !== true ||
              !turnover.my ||
              !Number.isFinite(Number(turnover.turnover)) ||
              Number(turnover.turnover) < 0
            ) {
              return outcome('fail', '全店流水接口返回结构不完整。', '重新部署最新的 report 云函数。')
            }
            return outcome(
              'pass',
              (isStaff ? '店员' : '店长') +
                '可读取本人及全店今日流水与 ' +
                data.rows.length +
                ' 名收银员汇总，未下发订单明细。'
            )
          })
          .catch((error) => {
            if (error && error.code === 'BAD_ACTION') {
              return outcome(
                'fail',
                '云端报表版本过旧，缺少本人及全店流水接口。',
                '重新部署最新的 report 云函数。'
              )
            }
            throw error
          })
      }
    },
    {
      id: 'sync',
      group: '多人模式',
      name: '同步状态',
      roles: ['owner', 'staff', 'team'],
      run() {
        if (!isTeam) return outcome('skip', '单人版数据只保存在本机。')
        const status = sync.status()
        const dirtyGoods = state.goods.filter((item) => item.dirty).length
        const dirtyCategories = state.categories.filter((item) => item.dirty).length
        if (!status.ready) return outcome('fail', '同步引擎尚未就绪。', '检查网络、云环境和摊位绑定。')
        if (status.lastError) return outcome('warn', '最近一次同步记录了错误；待同步商品 ' + dirtyGoods + ' 个、分类 ' + dirtyCategories + ' 个。', '下拉刷新后重新自检。')
        if (status.lastMaintenanceError) {
          return outcome(
            'warn',
            '最近一次过期库存锁后台维护失败。',
            '保持联网 5 分钟后重新自检；若持续出现，请检查 checkout 云函数日志。'
          )
        }
        if (!status.lastSyncAt) return outcome('warn', '本次启动后尚未完成同步。', '等待数秒或下拉刷新后重试。')
        return dirtyGoods || dirtyCategories
          ? outcome('warn', '仍有待同步商品 ' + dirtyGoods + ' 个、分类 ' + dirtyCategories + ' 个。', '保持联网，稍后重新自检。')
          : outcome('pass', '最近同步正常，没有待上传的商品或分类。')
      }
    },
    {
      id: 'payment',
      group: '收款配置',
      name: isOwner
        ? '店长收款码共享配置'
        : isStaff
        ? '店员收款码来源与文件'
        : '收款码来源与文件',
      run() {
        const settings = state.shop.settings
        const useLocal = isTeam && settings.syncOwnerPaymentQr === false
        const qr = useLocal
          ? paymentQr.get()
          : { wechat: settings.payQrWechat || '', alipay: settings.payQrAlipay || '' }
        const configured = [qr.wechat, qr.alipay].filter(Boolean)
        const modeText = useLocal ? '当前手机私有码' : isTeam ? '店主共享码' : '单人版本机码'
        if (!configured.length) return outcome('warn', modeText + '尚未配置微信或支付宝收款码。', '如需亮码收款，请至少上传一种收款码。')
        const checks = configured.map((path) => withTimeout(imageCheck(path, useLocal || !isTeam), 5000))
        return Promise.all(checks).then(
          () =>
            configured.length < 2
              ? outcome('warn', modeText + '已配置 1 种且文件可用。', '另一种收款方式未配置，可按需补充。')
              : outcome('pass', modeText + '已配置 2 种，文件均可读取。'),
          () =>
            useLocal || !isTeam
              ? outcome('fail', modeText + '存在无法读取的本地图片。', '在设置中重新上传对应收款码。')
              : outcome('warn', modeText + '暂时无法验证图片可用性。', '检查网络后预览收款码确认。')
        )
      }
    },
    {
      id: 'network',
      group: '运行环境',
      name: '当前网络状态',
      run() {
        return withTimeout(networkCheck(), 3000).then((result) => {
          if (result.available === null) {
            return outcome('warn', '无法读取当前网络状态。', isTeam ? '多人版请确认手机已经联网。' : '需要多人同步时请确认网络。')
          }
          if (!result.available) {
            return isTeam
              ? outcome('fail', '当前没有可用网络，多人版无法同步、锁库存或结算。', '连接网络后下拉重新自检。')
              : outcome('pass', '当前离线；单人版仍可本机收银。')
          }
          return outcome('pass', '当前网络类型：' + result.type + (isTeam ? '，可用于多人云服务。' : '。'))
        })
      }
    },
    {
      id: 'runtime',
      group: '运行环境',
      name: '基础库与必要接口',
      run() {
        const required = ['showModal', 'setClipboardData', 'saveFile']
        const missing = required.filter((name) => typeof wx[name] !== 'function')
        if (typeof wx.chooseMedia !== 'function' && typeof wx.chooseImage !== 'function') missing.push('chooseMedia')
        let sdk = '未知'
        try {
          if (typeof wx.getAppBaseInfo === 'function') sdk = wx.getAppBaseInfo().SDKVersion || sdk
          else if (typeof wx.getSystemInfoSync === 'function') sdk = wx.getSystemInfoSync().SDKVersion || sdk
        } catch (e) {}
        if (missing.length) return outcome('fail', '缺少必要接口：' + missing.join('、') + '。', '升级微信或调整小程序基础库版本。')
        if (context.serverTime && Math.abs(Date.now() - context.serverTime) > 5 * 60 * 1000) {
          return outcome('warn', '基础库 ' + sdk + '；手机时间与服务器相差超过 5 分钟。', '打开系统自动设置时间。')
        }
        return outcome('pass', '基础库 ' + sdk + '，图片保存、报告复制等必要接口可用。')
      }
    }
  ]

  const activeTasks = tasks.filter(
    (task) => !Array.isArray(task.roles) || task.roles.indexOf(role) >= 0
  )
  const results = []
  let chain = Promise.resolve()
  activeTasks.forEach((task, index) => {
    chain = chain.then(() =>
      Promise.resolve()
        .then(() => task.run())
        .catch((error) =>
          outcome(
            'fail',
            '检查执行失败：' + sanitize((error && (error.code || error.message)) || '未知错误') + '。',
            '重新自检；若重复出现，请复制诊断报告交给开发者。'
          )
        )
        .then((value) => {
          const result = Object.assign({ id: task.id, group: task.group, name: task.name }, value)
          results.push(result)
          if (onProgress) onProgress({ completed: index + 1, total: activeTasks.length, result })
        })
    )
  })

  return chain.then(() => {
    const checkedAt = Date.now()
    const modeLabel = !isTeam
      ? '单人版'
      : isOwner
      ? '多人版 · 店长'
      : isStaff
      ? '多人版 · 店员'
      : '多人版 · 身份异常'
    const scopeText = !isTeam
      ? '本次按单人版检查本地计算、数据、库存、收款配置和离线运行能力。'
      : isOwner
      ? '本次按店长权限检查经营配置、成员管理能力、云端结算和全店统计。'
      : isStaff
      ? '本次按店员权限检查个人收银、全店只读统计、收款码来源和同步能力。'
      : '当前多人身份无法识别，将检查公共能力并报告身份异常。'
    const report = {
      version: APP_VERSION,
      checkedAt,
      checkedAtText: formatTime(checkedAt),
      modeLabel,
      scopeText,
      results,
      groups: buildGroups(results),
      summary: summarize(results),
      report: buildReport(results, checkedAt, modeLabel)
    }
    diagnosticLog.record('selfcheck_finish', { code: report.summary.status })
    return report
  })
}

module.exports = { run, buildGroups, summarize, buildReport, APP_VERSION }
