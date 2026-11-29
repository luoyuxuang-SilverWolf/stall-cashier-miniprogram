const assert = require('assert')
const Module = require('module')

async function run() {
  const sourcePath = require.resolve('../core/sync')
  const state = {
    goods: [], categories: [], orders: [], logs: [],
    shop: { name: '摊位', businessEpoch: 0, settings: { allowNegativeStock: false } }
  }
  const through = Date.now()
  const pages = [
    {
      syncCursorVersion: 3, businessEpoch: 0, resetRequired: false, through,
      products: [], categories: [],
      snaps: [{ goodsId: 'goods_late', qty: 7, value: 2100, costKnown: true }],
      orders: [], movements: [], orderDone: true, movementDone: true,
      resourceCursors: { stock_snap: 'stock_late', products: '', categories: '' },
      resourceDone: { stock_snap: true, products: false, categories: true },
      shop: { name: '摊位', businessEpoch: 0, settings: {} }
    },
    {
      syncCursorVersion: 3, businessEpoch: 0, resetRequired: false, through,
      products: [{ resourceId: 'goods_late', name: '晚到的商品', version: 1 }],
      categories: [], snaps: [], orders: [], movements: [],
      orderDone: true, movementDone: true,
      resourceCursors: { stock_snap: 'stock_late', products: 'product_late', categories: '' },
      resourceDone: { stock_snap: true, products: true, categories: true },
      shop: { name: '摊位', businessEpoch: 0, settings: {} }
    }
  ]
  const cloud = {
    enabled: () => true,
    getShopId: () => 'shop_1',
    call: async (name, event) => {
      assert.strictEqual(name, 'sync')
      assert.strictEqual(event.syncCursorVersion, 3)
      return pages.shift()
    }
  }
  const store = {
    getMode: () => 'team', getState: () => state,
    flush() {}, notify() {}
  }
  const auth = { getProfile: () => ({ nameIssue: '', role: 'owner' }), saveProfile() {} }
  const originalLoad = Module._load
  let sync
  try {
    Module._load = function (request, parent, isMain) {
      if (parent && parent.filename === sourcePath) {
        if (request === './cloud') return cloud
        if (request === './store') return store
        if (request === './auth') return auth
      }
      return originalLoad.call(this, request, parent, isMain)
    }
    delete require.cache[sourcePath]
    sync = require(sourcePath)
  } finally {
    Module._load = originalLoad
    delete require.cache[sourcePath]
  }
  await sync.pullOnce()
  assert.strictEqual(pages.length, 0)
  assert.strictEqual(state.goods.length, 1)
  assert.strictEqual(state.goods[0].stock, 7)
  assert.strictEqual(state.goods[0].stockValue, 2100)
  assert.strictEqual(state.goods[0].inventoryCostKnown, true)
}

module.exports = { run }
