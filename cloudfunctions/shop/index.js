// 摊位与成员管理。成员文档使用 openid 作为 _id，保证一个微信号只能属于一个摊位。

const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const memberName = require('./member-name')
const memberGuard = require('./member-guard')
const versionGate = require('./version-gate')
const memberPermissions = require('./member-permissions')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const JOIN_WINDOW = 10 * 60 * 1000
const JOIN_MAX_FAILURES = 8
const JOIN_BLOCK = 30 * 60 * 1000
const MAX_MEMBERS = 10
const ROUND_RULES = ['none', 'round_jiao', 'floor_jiao', 'round_yuan', 'floor_yuan', 'ceil_yuan']
const BUSINESS_COLLECTIONS = [
  'report_backfill', 'report_days', 'report_changes', 'payment_events',
  'stock_outbox', 'orders', 'stock_snap', 'products', 'categories'
]
const DISSOLVE_STALE_MS = 2 * 60 * 1000

function fail(code, message, detail) {
  const error = new Error(message)
  error.code = code
  if (detail) error.detail = detail
  return error
}

function uid(prefix) {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
}

function existingData(result) {
  return result && result.data ? result.data : null
}

function isMissingDocument(error) {
  const message = String((error && (error.errMsg || error.message)) || '')
  return message.indexOf('document.get:fail') >= 0 && message.indexOf('does not exist') >= 0
}

async function getDocumentData(reference) {
  try {
    return existingData(await reference.get())
  } catch (error) {
    if (isMissingDocument(error)) return null
    throw error
  }
}

function checkedMemberName(value) {
  const checked = memberName.validate(value)
  if (!checked.ok) throw fail('BAD_NAME', checked.message)
  return checked
}

function memberNameDocumentId(shopId, normalizedName) {
  return crypto
    .createHash('sha256')
    .update(String(shopId) + ':' + String(normalizedName))
    .digest('hex')
    .slice(0, 40)
}

function memberId(member) {
  return String((member && (member._id || member.openid)) || '')
}

function assertShopManageable(shop) {
  if (shop && shop.dissolving === true) {
    throw fail('DISSOLVE_IN_PROGRESS', '摊位正在解散，暂时不能执行其他操作')
  }
}

async function assertExistingNameAvailable(shopId, checked, openid) {
  const result = await db.collection('members').where({ shopId }).limit(MAX_MEMBERS).get()
  const conflict = (result.data || []).some((member) => {
    if (memberId(member) === openid) return false
    const current = memberName.validate(member.nick)
    return current.ok && current.normalized === checked.normalized
  })
  if (conflict) throw fail('NAME_TAKEN', '这个称呼已经有人使用，请换一个')
}

async function reserveMemberName(transaction, shopId, checked, openid) {
  const documentId = memberNameDocumentId(shopId, checked.normalized)
  const current = await getDocumentData(transaction.collection('member_names').doc(documentId))
  if (current && current.openid !== openid) {
    throw fail('NAME_TAKEN', '这个称呼已经有人使用，请换一个')
  }
  await transaction.collection('member_names').doc(documentId).set({
    data: {
      shopId,
      openid,
      normalizedName: checked.normalized,
      displayName: checked.name,
      updatedAt: Date.now()
    }
  })
  return documentId
}

async function releaseMemberName(transaction, shopId, name, openid) {
  const checked = memberName.validate(name)
  if (!checked.ok) return
  const documentId = memberNameDocumentId(shopId, checked.normalized)
  const current = await getDocumentData(transaction.collection('member_names').doc(documentId))
  if (current && current.openid === openid) {
    await transaction.collection('member_names').doc(documentId).remove()
  }
}

function normalizedSettings(settings) {
  const source = settings || {}
  return {
    roundOffRule: ROUND_RULES.indexOf(source.roundOffRule) >= 0 ? source.roundOffRule : 'none',
    syncOwnerPaymentQr: source.syncOwnerPaymentQr !== false,
    payQrWechat: String(source.payQrWechat || '').slice(0, 500),
    payQrAlipay: String(source.payQrAlipay || '').slice(0, 500),
    allowNegativeStock: false
  }
}

function publicSettings(settings) {
  const result = normalizedSettings(settings)
  if (!result.syncOwnerPaymentQr) {
    result.payQrWechat = ''
    result.payQrAlipay = ''
  }
  return result
}

async function findMember(openid) {
  const direct = await getDocumentData(db.collection('members').doc(openid))
  if (direct) return Object.assign({ _id: openid }, direct)

  // 仅用于兼容开发阶段旧数据；新成员统一使用 openid 作为文档 ID。
  const legacy = await db.collection('members').where({ openid }).limit(1).get()
  return legacy.data[0] || null
}

async function requireOwner(openid) {
  const member = await findMember(openid)
  if (member) await memberGuard.assertAllowed(db, member)
  if (!member || member.role !== 'owner') throw fail('FORBIDDEN', '只有店长可以执行这个操作')
  return member
}

async function createShopAtomic(openid, event) {
  const shopId = uid('shop')
  const checkedName = checkedMemberName(event.nick)
  for (let i = 0; i < 20; i++) {
    const code = String(Math.floor(100000 + Math.random() * 900000))
    try {
      return await db.runTransaction(async (transaction) => {
        const currentMember = await getDocumentData(
          transaction.collection('members').doc(openid)
        )
        if (currentMember) {
          return { shopId: currentMember.shopId, alreadyExisted: true }
        }
        const occupied = await getDocumentData(transaction.collection('shop_codes').doc(code))
        if (occupied) throw fail('CODE_COLLISION', '摊位码已占用')

        const now = Date.now()
        await transaction.collection('shop_codes').doc(code).set({
          data: { shopId, createdAt: now }
        })
        await transaction.collection('shops').doc(shopId).set({
          data: {
            name: String(event.name || '我的摊位').trim().slice(0, 20) || '我的摊位',
            ownerOpenid: openid,
            code,
            memberCount: 1,
            businessEpoch: 0,
            businessResetting: false,
            dissolving: false,
            settings: normalizedSettings(event.settings),
            qrCleanupPending: [],
            createdAt: now,
            updatedAt: now
          }
        })
        await reserveMemberName(transaction, shopId, checkedName, openid)
        await transaction.collection('members').doc(openid).set({
          data: {
            shopId,
            openid,
            role: 'owner',
            nick: checkedName.name,
            normalizedName: checkedName.normalized,
            nameBlocked: false,
            avatar: String(event.avatar || '').slice(0, 500),
            createdAt: now,
            updatedAt: now
          }
        })
        return { shopId, alreadyExisted: false }
      })
    } catch (error) {
      if (!error || error.code !== 'CODE_COLLISION') throw error
    }
  }
  throw fail('CODE_BUSY', '暂时无法生成摊位码，请稍后重试')
}

async function joinShopAtomic(shopId, openid, event, fallbackCount, code) {
  const checkedName = checkedMemberName(event.nick)
  return db.runTransaction(async (transaction) => {
    const currentMember = await getDocumentData(transaction.collection('members').doc(openid))
    if (currentMember) return { shopId: currentMember.shopId, alreadyExisted: true }

    // 入店码必须在事务内再校验，否则重置邀请码的同时仍可能用旧码加入。
    const mapping = await getDocumentData(transaction.collection('shop_codes').doc(code))
    if (!mapping || mapping.shopId !== shopId) throw fail('BAD_CODE', '摊位码已失效')

    const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    assertShopManageable(shop)
    const memberCount = Math.max(1, Number(shop.memberCount) || Number(fallbackCount) || 1)
    if (memberCount >= MAX_MEMBERS) throw fail('MEMBER_LIMIT', '这个摊位的成员已满')

    const now = Date.now()
    await reserveMemberName(transaction, shopId, checkedName, openid)
    await transaction.collection('members').doc(openid).set({
      data: {
        shopId,
        openid,
        role: 'staff',
        nick: checkedName.name,
        normalizedName: checkedName.normalized,
        nameBlocked: false,
        avatar: String(event.avatar || '').slice(0, 500),
        createdAt: now,
        updatedAt: now
      }
    })
    await transaction.collection('shops').doc(shopId).update({
      data: { memberCount: memberCount + 1, updatedAt: now }
    })
    return { shopId, alreadyExisted: false }
  })
}

async function resetCodeAtomic(shopId) {
  for (let i = 0; i < 20; i++) {
    const code = String(Math.floor(100000 + Math.random() * 900000))
    try {
      return await db.runTransaction(async (transaction) => {
        const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
        if (!shop) throw fail('NO_SHOP', '摊位不存在')
        assertShopManageable(shop)
        const occupied = await getDocumentData(transaction.collection('shop_codes').doc(code))
        if (occupied) throw fail('CODE_COLLISION', '摊位码已占用')

        const now = Date.now()
        await transaction.collection('shop_codes').doc(code).set({
          data: { shopId, createdAt: now }
        })
        await transaction.collection('shops').doc(shopId).update({
          data: { code, updatedAt: now }
        })
        if (shop.code) {
          await transaction.collection('shop_codes').doc(shop.code).set({
            data: { shopId: '', revokedAt: now, updatedAt: now }
          })
        }
        return code
      })
    } catch (error) {
      if (!error || error.code !== 'CODE_COLLISION') throw error
    }
  }
  throw fail('CODE_BUSY', '暂时无法生成摊位码，请稍后重试')
}

async function shopInfo(shopId, openid) {
  const shop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!shop) throw fail('NO_SHOP', '摊位不存在')
  const memberResult = await db.collection('members').where({ shopId }).limit(MAX_MEMBERS).get()
  const members = memberResult.data || []
  const mine = openid ? await findMember(openid) : null
  const isOwner = !!(mine && mine.shopId === shopId && mine.role === 'owner')
  // 解散中仅允许店长重新进入管理菜单，以便网络中断后重试；店员继续被维护锁拦截。
  if (shop.dissolving === true && !isOwner) assertShopManageable(shop)
  const nameIssue = memberGuard.issue(mine, members)
  if (mine && mine.shopId === shopId && !!mine.nameBlocked !== !!nameIssue) {
    await db.collection('members').doc(mine._id).update({
      data: {
        nameBlocked: !!nameIssue,
        nameIssue: nameIssue || '',
        updatedAt: Date.now()
      }
    })
    mine.nameBlocked = !!nameIssue
  }

  return {
    shopId,
    name: shop.name || '我的摊位',
    code: isOwner ? shop.code : '',
    memberCount: members.length,
    businessEpoch: Math.max(0, Math.round(Number(shop.businessEpoch) || 0)),
    settings: publicSettings(shop.settings),
    capabilities: {
      memberNameGuard: true,
      clearBusinessData: true,
      pagedBusinessClear: true,
      dissolveShop: true,
      sharedPaymentQr: true,
      maxMembers: MAX_MEMBERS
    },
    me:
      mine && mine.shopId === shopId
        ? {
            name: mine.nick || '',
            avatar: mine.avatar || '',
            role: mine.role || 'staff',
            permissions: memberPermissions.normalize(mine.permissions),
            nameIssue
          }
        : null
  }
}

async function readJoinLimit(openid) {
  return getDocumentData(db.collection('join_limits').doc(openid))
}

async function assertJoinAllowed(openid) {
  const limit = await readJoinLimit(openid)
  if (limit && Number(limit.blockedUntil) > Date.now()) {
    throw fail('JOIN_RATE_LIMIT', '尝试次数过多，请稍后再试')
  }
}

async function recordJoinFailure(openid) {
  await db.runTransaction(async (transaction) => {
    const now = Date.now()
    const current = await getDocumentData(transaction.collection('join_limits').doc(openid))
    const inWindow = current && now - Number(current.windowStartedAt || 0) < JOIN_WINDOW
    const failures = inWindow ? Number(current.failures || 0) + 1 : 1
    await transaction.collection('join_limits').doc(openid).set({
      data: {
        failures,
        windowStartedAt: inWindow ? current.windowStartedAt : now,
        blockedUntil: failures >= JOIN_MAX_FAILURES ? now + JOIN_BLOCK : 0,
        updatedAt: now
      }
    })
  })
}

async function clearJoinFailures(openid) {
  await db.collection('join_limits').doc(openid).remove().catch(() => null)
}

async function listMembers(shopId) {
  const result = await db.collection('members').where({ shopId }).limit(MAX_MEMBERS).get()
  return result.data.map((member) => ({
    id: member._id,
    name: member.nick || '',
    avatar: member.avatar || '',
    role: member.role || 'staff',
    permissions: memberPermissions.normalize(member.permissions),
    createdAt: member.createdAt || 0
  }))
}

async function updateMemberAtomic(member, openid, event, checkedName) {
  return db.runTransaction(async (transaction) => {
    const current = await getDocumentData(transaction.collection('members').doc(member._id))
    if (!current || current.shopId !== member.shopId) {
      throw fail('MEMBERSHIP_CHANGED', '成员关系已变化，请刷新')
    }
    const shop = await getDocumentData(transaction.collection('shops').doc(member.shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    assertShopManageable(shop)
    await reserveMemberName(transaction, member.shopId, checkedName, openid)
    const previous = memberName.validate(current.nick)
    if (previous.ok && previous.normalized !== checkedName.normalized) {
      await releaseMemberName(transaction, member.shopId, previous.name, openid)
    }
    await transaction.collection('members').doc(member._id).update({
      data: {
        nick: checkedName.name,
        normalizedName: checkedName.normalized,
        nameBlocked: false,
        nameIssue: '',
        avatar: String(event.avatar || '').slice(0, 500),
        updatedAt: Date.now()
      }
    })
    return { updated: true }
  })
}

async function removeMemberAtomic(shopId, memberId) {
  return db.runTransaction(async (transaction) => {
    const target = await getDocumentData(transaction.collection('members').doc(memberId))
    if (!target || target.shopId !== shopId || target.role === 'owner') {
      throw fail('BAD_MEMBER', '成员不存在')
    }
    const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    assertShopManageable(shop)
    const now = Date.now()
    const memberCount = Math.max(1, Number(shop.memberCount) || 1)
    await releaseMemberName(transaction, shopId, target.nick, target.openid || memberId)
    await transaction.collection('members').doc(memberId).remove()
    await transaction.collection('shops').doc(shopId).update({
      data: { memberCount: Math.max(1, memberCount - 1), updatedAt: now }
    })
    return { removed: memberId }
  })
}

async function updateMemberPermissions(shopId, memberId, permissions) {
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
      Object.keys(permissions).some((key) => !(key in memberPermissions.DEFAULTS) ||
        typeof permissions[key] !== 'boolean')) {
    throw fail('BAD_PERMISSIONS', '店员权限格式不正确')
  }
  return db.runTransaction(async (transaction) => {
    const ref = transaction.collection('members').doc(memberId)
    const target = await getDocumentData(ref)
    if (!target || target.shopId !== shopId || target.role !== 'staff') {
      throw fail('BAD_MEMBER', '店员不存在')
    }
    const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    assertShopManageable(shop)
    const next = memberPermissions.normalize(Object.assign({}, target.permissions, permissions))
    if (next.restock && !next.manageCost) {
      throw fail('BAD_PERMISSIONS', '入库权限需要同时开放成本修改权限')
    }
    await ref.update({ data: { permissions: next, updatedAt: Date.now() } })
    return { memberId, permissions: next }
  })
}

async function leaveShopAtomic(memberId, shopId) {
  return db.runTransaction(async (transaction) => {
    const member = await getDocumentData(transaction.collection('members').doc(memberId))
    if (!member) return { left: true }
    if (member.shopId !== shopId) throw fail('MEMBERSHIP_CHANGED', '成员关系已变化，请刷新')
    if (member.role === 'owner') throw fail('OWNER_CANNOT_LEAVE', '店长需先处理摊位后才能退出')
    const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    assertShopManageable(shop)
    const now = Date.now()
    const memberCount = Math.max(1, Number(shop.memberCount) || 1)
    await releaseMemberName(transaction, shopId, member.nick, member.openid || memberId)
    await transaction.collection('members').doc(memberId).remove()
    await transaction.collection('shops').doc(shopId).update({
      data: { memberCount: Math.max(1, memberCount - 1), updatedAt: now }
    })
    return { left: true }
  })
}

async function activePaymentHolds(shopId) {
  const result = await db
    .collection('orders')
    .where({
      shopId,
      status: 'pending_payment',
      holdExpiresAt: _.gt(Date.now())
    })
    .count()
  return Math.max(0, Number(result && result.total) || 0)
}

async function unsettledCreditCount(shopId) {
  const result = await db
    .collection('orders')
    .where({
      shopId,
      status: 'paid',
      payMethod: 'credit',
      settled: _.neq(true)
    })
    .count()
  return Math.max(0, Number(result && result.total) || 0)
}

async function beginBusinessReset(shopId) {
  if (await activePaymentHolds(shopId)) {
    throw fail('ACTIVE_PAYMENT', '当前有人正在亮码收款，请完成或取消收款后再清除')
  }

  const state = await db.runTransaction(async (transaction) => {
    const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    if (shop.dissolving === true) {
      throw fail('DISSOLVE_IN_PROGRESS', '摊位正在解散，不能清除经营数据')
    }
    if (shop.businessResetting === true) {
      const startedAt = Number(shop.businessResetStartedAt) || 0
      if (startedAt && Date.now() - startedAt < 30 * 1000) {
        throw fail('RESET_IN_PROGRESS', '经营数据正在清除，请稍后查看结果')
      }
      return {
        businessEpoch: Math.max(0, Math.round(Number(shop.businessEpoch) || 0)),
        resumed: true,
        resetAt: startedAt || Date.now()
      }
    }
    const now = Date.now()
    const businessEpoch = Math.max(0, Math.round(Number(shop.businessEpoch) || 0))
    await transaction.collection('shops').doc(shopId).update({
      data: {
        businessResetting: true,
        businessResetStartedAt: now,
        updatedAt: now
      }
    })
    return { businessEpoch, resumed: false, resetAt: now }
  })

  // 防止“检查收款状态”与“开启维护锁”之间恰好产生新的库存锁。
  if (!state.resumed && (await activePaymentHolds(shopId))) {
    await db.collection('shops').doc(shopId).update({
      data: { businessResetting: false, updatedAt: Date.now() }
    })
    throw fail('ACTIVE_PAYMENT', '当前有人正在亮码收款，请完成或取消收款后再清除')
  }
  return state
}

async function clearBusinessData(shopId) {
  const reset = await beginBusinessReset(shopId)
  const deleted = {}
  try {
    for (const collectionName of BUSINESS_COLLECTIONS) {
      // 云数据库批量删除存在单次处理上限；循环删除并确认集合已清空。
      deleted[collectionName] = await removeAllByShop(collectionName, shopId)
    }

    const finishedAt = Date.now()
    await db
      .collection('categories')
      .doc(shopId + '__cat_default')
      .set({
        data: {
          shopId,
          resourceId: 'cat_default',
          name: '未分类',
          sort: 0,
          deleted: false,
          deletedAt: null,
          version: 1,
          createdAt: finishedAt,
          updatedAt: finishedAt
        }
      })
    await db.collection('shops').doc(shopId).update({
      data: {
        // 只有清理完整且默认分类已恢复，才发布新代次。预检失败不改变代次。
        businessEpoch: reset.businessEpoch + 1,
        businessResetting: false,
        businessResetFinishedAt: finishedAt,
        updatedAt: finishedAt
      }
    })
    return {
      businessEpoch: reset.businessEpoch + 1,
      resetAt: finishedAt,
      defaultCategoryVersion: 1,
      deleted
    }
  } catch (error) {
    console.error('[shop] clearBusinessData incomplete', error)
    await db
      .collection('shops')
      .doc(shopId)
      .update({ data: { businessResetStartedAt: 0, updatedAt: Date.now() } })
      .catch(() => null)
    throw fail(
      'RESET_INCOMPLETE',
      '经营数据清除未完成，请保持网络后重新执行清除',
      { businessEpoch: reset.businessEpoch }
    )
  }
}

async function dissolutionBlockers(shopId) {
  const values = await Promise.all([
    activePaymentHolds(shopId),
    unsettledCreditCount(shopId)
  ])
  return { activeHolds: values[0], unsettledCredits: values[1] }
}

function assertNoDissolutionBlockers(blockers) {
  if (blockers.activeHolds) {
    throw fail(
      'ACTIVE_PAYMENT',
      '当前有 ' + blockers.activeHolds + ' 笔亮码收款尚未完成，请完成或取消后再解散'
    )
  }
  if (blockers.unsettledCredits) {
    throw fail(
      'UNSETTLED_CREDIT',
      '当前有 ' + blockers.unsettledCredits + ' 笔赊账尚未结清，请结清后再解散'
    )
  }
}

async function unlockDissolution(shopId) {
  await db
    .collection('shops')
    .doc(shopId)
    .update({
      data: {
        dissolving: false,
        dissolveStartedAt: 0,
        businessResetting: false,
        updatedAt: Date.now()
      }
    })
    .catch(() => null)
}

async function beginShopDissolution(shopId) {
  assertNoDissolutionBlockers(await dissolutionBlockers(shopId))

  const state = await db.runTransaction(async (transaction) => {
    const shop = await getDocumentData(transaction.collection('shops').doc(shopId))
    if (!shop) throw fail('NO_SHOP', '摊位不存在')
    const now = Date.now()
    if (shop.dissolving === true) {
      const startedAt = Number(shop.dissolveStartedAt) || 0
      if (startedAt && now - startedAt < DISSOLVE_STALE_MS) {
        throw fail('DISSOLVE_IN_PROGRESS', '摊位正在解散，请勿重复操作')
      }
      return { shop, resumed: true }
    }
    if (shop.businessResetting === true) {
      throw fail('RESET_IN_PROGRESS', '经营数据正在清除，请完成后再解散摊位')
    }
    await transaction.collection('shops').doc(shopId).update({
      data: {
        dissolving: true,
        dissolveStartedAt: now,
        businessResetting: true,
        updatedAt: now
      }
    })
    return { shop, resumed: false }
  })

  // 防止第一次检查与维护锁生效之间产生新锁或新赊账。
  try {
    assertNoDissolutionBlockers(await dissolutionBlockers(shopId))
  } catch (error) {
    await unlockDissolution(shopId)
    throw error
  }
  return state.shop
}

async function removeAllByShop(collectionName, shopId) {
  let total = 0
  for (let round = 0; round < 200; round++) {
    const result = await db.collection(collectionName).where({ shopId }).remove()
    const removed = Math.max(
      0,
      Number(
        (result && result.deleted) ||
          (result && result.stats && result.stats.removed) ||
          0
      ) || 0
    )
    total += removed
    if (!removed) break
  }
  const remaining = await db.collection(collectionName).where({ shopId }).count()
  if (Number(remaining && remaining.total) > 0) {
    throw fail('DISSOLVE_INCOMPLETE', collectionName + ' 数据尚未删除完成，请重新执行解散')
  }
  return total
}

function sharedPaymentFiles(shopId, settings) {
  const prefix = '/shops/' + shopId + '/payment-'
  const source = settings || {}
  return [source.payQrWechat, source.payQrAlipay].concat(source.qrCleanupPending || [])
    .map((value) => String(value || ''))
    .filter((value, index, list) =>
      value.indexOf('cloud://') === 0 &&
      value.indexOf(prefix) >= 0 &&
      list.indexOf(value) === index
    )
}

async function cleanupUnreferencedPaymentFiles(shopId) {
  const shop = await getDocumentData(db.collection('shops').doc(shopId))
  if (!shop) return 0
  const referenced = sharedPaymentFiles(shopId, shop.settings)
  const pending = sharedPaymentFiles(shopId, { qrCleanupPending: shop.qrCleanupPending })
    .filter((id) => referenced.indexOf(id) < 0)
  if (!pending.length) return 0
  let removed = 0
  for (const fileId of pending) {
    try {
      await deleteSharedPaymentFiles(shopId, { payQrWechat: fileId })
      await db.runTransaction(async (transaction) => {
        const current = await getDocumentData(transaction.collection('shops').doc(shopId))
        if (!current) return
        const currentRefs = sharedPaymentFiles(shopId, current.settings)
        if (currentRefs.indexOf(fileId) >= 0) return
        await transaction.collection('shops').doc(shopId).update({
          data: { qrCleanupPending: (current.qrCleanupPending || [])
            .filter((item) => item !== fileId) }
        })
      })
      removed++
    } catch (error) {
      console.warn('[shop] payment file cleanup pending', String(error && error.message || error))
    }
  }
  return removed
}

async function deleteSharedPaymentFiles(shopId, settings) {
  const fileList = sharedPaymentFiles(shopId, settings)
  if (!fileList.length) return 0
  try {
    const result = await cloud.deleteFile({ fileList })
    const failed = ((result && result.fileList) || []).filter((item) => {
      if (!item || Number(item.status) === 0) return false
      return !/不存在|not\s*exist|not\s*found/i.test(String(item.errMsg || ''))
    })
    if (failed.length) throw new Error('共享收款码文件删除失败')
    return fileList.length
  } catch (error) {
    if (/不存在|not\s*exist|not\s*found/i.test(String((error && error.message) || error))) {
      return fileList.length
    }
    throw error
  }
}

async function dissolveShop(shopId) {
  const shop = await beginShopDissolution(shopId)
  const deleted = {}
  try {
    deleted.sharedPaymentFiles = await deleteSharedPaymentFiles(shopId,
      Object.assign({}, shop.settings || {}, { qrCleanupPending: shop.qrCleanupPending || [] }))
    const businessDeleted = await Promise.all(
      BUSINESS_COLLECTIONS.map((collectionName) =>
        removeAllByShop(collectionName, shopId)
      )
    )
    BUSINESS_COLLECTIONS.forEach((collectionName, index) => {
      deleted[collectionName] = businessDeleted[index]
    })

    const values = await Promise.all([
      db.collection('members').where({ shopId }).limit(100).get(),
      db.collection('member_names').where({ shopId }).limit(100).get()
    ])
    const members = values[0].data || []
    const names = values[1].data || []

    await db.runTransaction(async (transaction) => {
      const current = await getDocumentData(transaction.collection('shops').doc(shopId))
      if (!current) return
      if (current.dissolving !== true) {
        throw fail('DISSOLVE_INTERRUPTED', '解散锁已失效，请重新执行')
      }
      const code = String(current.code || '')
      if (code) {
        const mapping = await getDocumentData(transaction.collection('shop_codes').doc(code))
        if (mapping && mapping.shopId === shopId) {
          await transaction.collection('shop_codes').doc(code).remove()
        }
      }
      for (const item of names) {
        if (item && item._id) await transaction.collection('member_names').doc(item._id).remove()
      }
      for (const item of members) {
        if (item && item._id) await transaction.collection('members').doc(item._id).remove()
      }
      await transaction.collection('shops').doc(shopId).remove()
    })

    deleted.members = members.length
    deleted.member_names = names.length
    deleted.shops = 1
    return { dissolved: true, deleted }
  } catch (error) {
    console.error('[shop] dissolveShop incomplete', error)
    // 保持维护锁，但允许店长立即再次执行幂等清理。
    await db
      .collection('shops')
      .doc(shopId)
      .update({ data: { dissolveStartedAt: 0, updatedAt: Date.now() } })
      .catch(() => null)
    throw fail(
      'DISSOLVE_INCOMPLETE',
      '摊位解散未完成，请保持网络后重新执行解散',
      { cause: String((error && (error.code || error.message)) || error) }
    )
  }
}

exports.main = async (event) => {
  event = event || {}
  const { OPENID } = cloud.getWXContext()
  const action = event.action

  try {
    await versionGate.assertClientVersion(db, event)
    if (action === 'create') {
      const existed = await findMember(OPENID)
      if (existed) {
        return {
          ok: true,
          data: Object.assign(await shopInfo(existed.shopId, OPENID), { alreadyExisted: true })
        }
      }

      const created = await createShopAtomic(OPENID, event)
      const info = await shopInfo(created.shopId, OPENID)
      return {
        ok: true,
        data: created.alreadyExisted ? Object.assign(info, { alreadyExisted: true }) : info
      }
    }

    if (action === 'join') {
      await assertJoinAllowed(OPENID)
      const code = String(event.code || '').trim()
      if (!/^\d{6}$/.test(code)) return { ok: false, error: 'BAD_CODE', message: '摊位码是 6 位数字' }

      const existed = await findMember(OPENID)
      if (existed) {
        return {
          ok: true,
          data: Object.assign(await shopInfo(existed.shopId, OPENID), { alreadyExisted: true })
        }
      }

      const mapping = await getDocumentData(db.collection('shop_codes').doc(code))
      const shopId = mapping && mapping.shopId
      if (!shopId) {
        await recordJoinFailure(OPENID)
        return { ok: false, error: 'BAD_CODE', message: '没找到这个摊位码' }
      }

      const checkedName = checkedMemberName(event.nick)
      await assertExistingNameAvailable(shopId, checkedName, OPENID)

      const count = await db.collection('members').where({ shopId }).count()
      if (count.total >= MAX_MEMBERS) {
        return { ok: false, error: 'MEMBER_LIMIT', message: '这个摊位的成员已满' }
      }

      const joined = await joinShopAtomic(shopId, OPENID, event, count.total, code)
      await clearJoinFailures(OPENID)
      return {
        ok: true,
        data: joined.alreadyExisted
          ? Object.assign(await shopInfo(joined.shopId, OPENID), { alreadyExisted: true })
          : await shopInfo(joined.shopId, OPENID)
      }
    }

    if (action === 'updateMe') {
      const member = await findMember(OPENID)
      if (!member) return { ok: false, error: 'NO_SHOP', message: '还没绑定摊位' }
      const checkedName = checkedMemberName(event.nick)
      await assertExistingNameAvailable(member.shopId, checkedName, OPENID)
      await updateMemberAtomic(member, OPENID, event, checkedName)
      return { ok: true, data: await shopInfo(member.shopId, OPENID) }
    }

    if (action === 'info') {
      const member = await findMember(OPENID)
      if (!member) return { ok: true, data: null }
      return { ok: true, data: await shopInfo(member.shopId, OPENID) }
    }

    if (action === 'members') {
      const owner = await requireOwner(OPENID)
      return { ok: true, data: await listMembers(owner.shopId) }
    }

    if (action === 'updateMemberPermissions') {
      const owner = await requireOwner(OPENID)
      const memberId = String(event.memberId || '').trim()
      if (!memberId || memberId === OPENID) throw fail('BAD_MEMBER', '请选择店员')
      return { ok: true, data: await updateMemberPermissions(owner.shopId, memberId, event.permissions) }
    }

    if (action === 'updateShop') {
      const owner = await requireOwner(OPENID)
      await db.runTransaction(async (transaction) => {
        const current = await getDocumentData(
          transaction.collection('shops').doc(owner.shopId)
        )
        if (!current) throw fail('NO_SHOP', '摊位不存在')
        assertShopManageable(current)
        const patch = { updatedAt: Date.now() }
        if (event.name !== undefined) {
          patch.name = String(event.name || '').trim().slice(0, 20) || '我的摊位'
        }
        if (event.settings && typeof event.settings === 'object') {
          patch.settings = normalizedSettings(
            Object.assign({}, current.settings || {}, event.settings)
          )
          const oldFiles = sharedPaymentFiles(owner.shopId, current.settings)
          const newFiles = sharedPaymentFiles(owner.shopId, patch.settings)
          // 已排队清理的旧文件不能重新成为当前收款码；并发设置更新可能
          // 正在删除它，允许复用会留下指向已删除图片的收款码。
          const pendingFiles = sharedPaymentFiles(owner.shopId, {
            qrCleanupPending: current.qrCleanupPending || []
          })
          if (newFiles.some((id) => pendingFiles.indexOf(id) >= 0)) {
            throw fail('PAYMENT_FILE_STALE', '收款码图片已失效，请重新上传')
          }
          patch.qrCleanupPending = Array.from(new Set((current.qrCleanupPending || [])
            .concat(oldFiles.filter((id) => newFiles.indexOf(id) < 0))))
        }
        await transaction.collection('shops').doc(owner.shopId).update({ data: patch })
      })
      if (event.settings && typeof event.settings === 'object') {
        await cleanupUnreferencedPaymentFiles(owner.shopId)
      }
      return { ok: true, data: await shopInfo(owner.shopId, OPENID) }
    }

    if (action === 'discardPaymentFile') {
      const owner = await requireOwner(OPENID)
      const fileId = String(event.fileId || '')
      const allowed = sharedPaymentFiles(owner.shopId, { payQrWechat: fileId })
      if (!allowed.length) throw fail('BAD_FILE', '收款码文件路径不正确')
      const current = await getDocumentData(db.collection('shops').doc(owner.shopId))
      if (!current) throw fail('NO_SHOP', '摊位不存在')
      if (sharedPaymentFiles(owner.shopId, current.settings).indexOf(fileId) >= 0) {
        return { ok: true, data: { deleted: false, referenced: true } }
      }
      await deleteSharedPaymentFiles(owner.shopId, { payQrWechat: fileId })
      return { ok: true, data: { deleted: true } }
    }

    if (action === 'resetCode') {
      const owner = await requireOwner(OPENID)
      await resetCodeAtomic(owner.shopId)
      return { ok: true, data: await shopInfo(owner.shopId, OPENID) }
    }

    if (action === 'clearBusinessData') {
      const owner = await requireOwner(OPENID)
      const result = await clearBusinessData(owner.shopId)
      return {
        ok: true,
        data: Object.assign(await shopInfo(owner.shopId, OPENID), result)
      }
    }

    if (action === 'dissolveShop') {
      const owner = await requireOwner(OPENID)
      if (String(event.confirmation || '').trim() !== '解散摊位') {
        return { ok: false, error: 'CONFIRM_REQUIRED', message: '请输入“解散摊位”确认操作' }
      }
      return { ok: true, data: await dissolveShop(owner.shopId) }
    }

    if (action === 'removeMember') {
      const owner = await requireOwner(OPENID)
      const memberId = String(event.memberId || '').trim()
      if (!memberId || memberId === OPENID) {
        return { ok: false, error: 'BAD_MEMBER', message: '不能移除店长自己' }
      }
      return { ok: true, data: await removeMemberAtomic(owner.shopId, memberId) }
    }

    if (action === 'leave') {
      const member = await findMember(OPENID)
      if (!member) return { ok: true, data: { left: true } }
      if (member.role === 'owner') {
        return { ok: false, error: 'OWNER_CANNOT_LEAVE', message: '店长需先处理摊位后才能退出' }
      }
      return { ok: true, data: await leaveShopAtomic(member._id, member.shopId) }
    }

    return { ok: false, error: 'BAD_ACTION', message: '未知操作' }
  } catch (error) {
    if (error && error.code) {
      return { ok: false, error: error.code, message: error.message, detail: error.detail }
    }
    console.error('[shop] failed', error)
    return { ok: false, error: 'SERVER', message: '成员服务暂时不可用' }
  }
}
