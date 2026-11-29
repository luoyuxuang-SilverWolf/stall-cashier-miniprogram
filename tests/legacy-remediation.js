const assert = require('assert')

async function run() {
  const guard = require('../cloudfunctions/shop/member-guard')
  const members = [
    { _id: 'owner', shopId: 'shop_1', nick: '小明', createdAt: 1 },
    { _id: 'staff', shopId: 'shop_1', nick: '小明', createdAt: 2, nameBlocked: false },
    { _id: 'bad', shopId: 'shop_1', nick: '店员_3', createdAt: 3 }
  ]
  const db = { collection() { return { where() { return { limit() { return {
    async get() { return { data: members } }
  } } } } } } }
  assert.strictEqual(guard.issue(members[0], members), '')
  assert.match(guard.issue(members[1], members), /重复/)
  await assert.rejects(() => guard.assertAllowed(db, members[1]),
    (error) => error.code === 'NAME_CONFLICT')
  await assert.rejects(() => guard.assertAllowed(db, members[2]),
    (error) => error.code === 'NAME_CONFLICT')
  await guard.assertAllowed(db, members[0])

  const oldKey = process.env.CREDIT_DATA_KEY
  const checkoutCrypto = require('../cloudfunctions/checkout/credit-crypto')
  const syncCrypto = require('../cloudfunctions/sync/credit-crypto')
  try {
    delete process.env.CREDIT_DATA_KEY
    assert.strictEqual(checkoutCrypto.isReady(), false)
    assert.throws(() => checkoutCrypto.encrypt('顾客', '13800138000'),
      (error) => error.code === 'CREDIT_KEY_MISSING')
    process.env.CREDIT_DATA_KEY = '7a'.repeat(32)
    const encrypted = checkoutCrypto.encrypt('顾客甲', '13800138000')
    assert(!encrypted.includes('顾客甲'))
    assert(!encrypted.includes('13800138000'))
    assert.deepStrictEqual(syncCrypto.decrypt(encrypted),
      { name: '顾客甲', phone: '13800138000' })
    const safe = syncCrypto.publicOrder({
      creditSecure: encrypted, creditName: '', creditPhone: '',
      holdToken: 'secret', displayPermit: 'permit', requestHash: 'hash'
    })
    assert.strictEqual(safe.creditName, '顾客甲')
    assert.strictEqual(safe.creditPhone, '13800138000')
    for (const key of ['creditSecure', 'holdToken', 'displayPermit', 'requestHash']) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(safe, key), false)
    }
    assert.throws(() => syncCrypto.decrypt(encrypted.slice(0, -3) + 'xxx'))
  } finally {
    if (oldKey === undefined) delete process.env.CREDIT_DATA_KEY
    else process.env.CREDIT_DATA_KEY = oldKey
  }
}

module.exports = { run }
