// 客户端权限只负责界面与误操作拦截；真正的权限边界仍在云函数。

const store = require('./store')
const auth = require('./auth')
const memberPermissions = require('./member-permissions')

function isTeam() {
  return store.getMode() === 'team'
}

function role() {
  return auth.getProfile().role || ''
}

function isOwner() {
  const profile = auth.getProfile()
  return !isTeam() || (profile.role === 'owner' && !profile.nameIssue)
}

function canEnterTeam() {
  const profile = auth.getProfile()
  return !!profile.name && !profile.nameIssue
}

function canManageCatalog() {
  return can('createProduct') || can('editProduct')
}

function canManageInventory() {
  return can('restock') || can('stocktake') || can('manageCost') ||
    can('manageShelf') || can('editProduct')
}

function can(key) {
  if (!isTeam()) return true
  const profile = auth.getProfile()
  return !profile.nameIssue && memberPermissions.allows(profile, key)
}

function guard(key, message) {
  if (can(key)) return true
  if (typeof wx !== 'undefined' && wx.showToast) {
    wx.showToast({ title: message || '店长未开放此权限', icon: 'none' })
  }
  return false
}

function guardOwner(message) {
  if (isOwner()) return true
  if (typeof wx !== 'undefined' && wx.showToast) {
    wx.showToast({ title: message || '仅店长可操作', icon: 'none' })
  }
  return false
}

module.exports = {
  isTeam,
  role,
  isOwner,
  canEnterTeam,
  canManageCatalog,
  canManageInventory,
  can,
  guard,
  guardOwner
}
