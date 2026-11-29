const assert = require('assert')
const Module = require('module')

function fakeCloud() {
  const records = Object.create(null)
  let holdCounts = []
  function collection(name) {
    if (!records[name]) records[name] = Object.create(null)
    return {
      doc(id) {
        return {
          async get() {
            const data = records[name][id]
            if (!data) {
              const error = new Error('document.get:fail document with _id ' + id + ' does not exist')
              error.errMsg = error.message
              throw error
            }
            return { data: Object.assign({ _id: id }, data) }
          },
          async update({ data }) { Object.assign(records[name][id], data) },
          async set({ data }) { records[name][id] = Object.assign({}, data) },
          async remove() { delete records[name][id] }
        }
      },
      where(condition) {
        const matches = () => Object.entries(records[name])
          .filter(([, data]) => Object.keys(condition).every((key) =>
            key === 'holdExpiresAt' || data[key] === condition[key]))
          .map(([id, data]) => Object.assign({ _id: id }, data))
        return {
          limit() { return this },
          async get() { return { data: matches() } },
          async count() {
            if (name === 'orders' && condition.status === 'pending_payment') {
              return { total: holdCounts.length ? holdCounts.shift() : 0 }
            }
            return { total: matches().length }
          },
          async remove() {
            const found = matches()
            found.forEach((item) => delete records[name][item._id])
            return { deleted: found.length }
          }
        }
      }
    }
  }
  return {
    DYNAMIC_CURRENT_ENV: 'test',
    init() {},
    database() {
      return {
        command: { gt: (value) => ({ gt: value }), neq: (value) => ({ neq: value }) },
        collection,
        runTransaction: async (work) => work({ collection })
      }
    },
    getWXContext() { return { OPENID: 'owner' } },
    seed(name, id, data) { collection(name); records[name][id] = data },
    read(name, id) { return records[name] && records[name][id] },
    setHoldCounts(...counts) { holdCounts = counts }
  }
}

async function run() {
  const cloud = fakeCloud()
  const sourcePath = require.resolve('../cloudfunctions/shop/index')
  const originalLoad = Module._load
  let shop
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'wx-server-sdk') return cloud
      return originalLoad.call(this, request, parent, isMain)
    }
    delete require.cache[sourcePath]
    shop = require(sourcePath)
  } finally {
    Module._load = originalLoad
    delete require.cache[sourcePath]
  }
  cloud.seed('app_config', 'client_version', { minClientVersion: '0.9.5' })
  cloud.seed('shops', 'shop_1', { businessEpoch: 7, businessResetting: false, dissolving: false })
  cloud.seed('members', 'owner', { shopId: 'shop_1', role: 'owner', nick: '店长' })
  const invoke = (event) => shop.main(Object.assign({ clientVersion: '0.9.5' }, event))

  cloud.setHoldCounts(0, 1)
  const resetBlocked = await invoke({ action: 'clearBusinessData' })
  assert.strictEqual(resetBlocked.error, 'ACTIVE_PAYMENT')
  assert.strictEqual(cloud.read('shops', 'shop_1').businessEpoch, 7,
    '清除二次预检发现新库存锁时不能提高代次')
  assert.strictEqual(cloud.read('shops', 'shop_1').businessResetting, false)

  cloud.setHoldCounts(0, 1)
  const dissolveBlocked = await invoke({ action: 'dissolveShop', confirmation: '解散摊位' })
  assert.strictEqual(dissolveBlocked.error, 'ACTIVE_PAYMENT')
  assert.strictEqual(cloud.read('shops', 'shop_1').businessEpoch, 7,
    '解散二次预检发现新库存锁时不能提高代次')
  assert.strictEqual(cloud.read('shops', 'shop_1').businessResetting, false)
  assert.strictEqual(cloud.read('shops', 'shop_1').dissolving, false)

  cloud.setHoldCounts(0, 0)
  const cleared = await invoke({ action: 'clearBusinessData' })
  assert.strictEqual(cleared.ok, true, cleared.message)
  assert.strictEqual(cleared.data.businessEpoch, 8)
  assert.strictEqual(cloud.read('shops', 'shop_1').businessEpoch, 8,
    '成功清理后才发布新代次')
  assert(cloud.read('categories', 'shop_1__cat_default'))

  const retiredQr = 'cloud://test/shops/shop_1/payment-wechat-old.jpg'
  const currentQr = 'cloud://test/shops/shop_1/payment-wechat-new.jpg'
  cloud.seed('shops', 'shop_1', {
    businessEpoch: 8, businessResetting: false, dissolving: false,
    settings: { payQrWechat: currentQr, payQrAlipay: '' },
    qrCleanupPending: [retiredQr]
  })
  const staleQr = await invoke({
    action: 'updateShop', settings: { payQrWechat: retiredQr }
  })
  assert.strictEqual(staleQr.error, 'PAYMENT_FILE_STALE')
  assert.strictEqual(cloud.read('shops', 'shop_1').settings.payQrWechat, currentQr)
}

module.exports = { run }
