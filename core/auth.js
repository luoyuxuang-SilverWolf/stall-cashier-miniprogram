// 身份资料：openid 就是账号，这里只管「昵称 + 头像」
// 云端成员表里叫 nick / avatar，本地叫 name / avatar

const storage = require('./storage')
const cloud = require('./cloud')
const memberPermissions = require('./member-permissions')

const KEY = 'profile_v1'

function getProfile() {
  const p = storage.get(KEY, null)
  if (!p || typeof p !== 'object') return { name: '', avatar: '', role: '', nameIssue: '', permissions: memberPermissions.normalize() }
  return {
    name: p.name || '',
    avatar: p.avatar || '',
    role: p.role || '',
    nameIssue: p.nameIssue || '',
    permissions: memberPermissions.normalize(p.permissions)
  }
}

/** 局部更新：只传你想改的字段，其余保持 */
function saveProfile(patch) {
  const cur = getProfile()
  const next = {
    name: patch && patch.name !== undefined ? String(patch.name).slice(0, 12) : cur.name,
    avatar: patch && patch.avatar !== undefined ? patch.avatar : cur.avatar,
    role: patch && patch.role !== undefined ? patch.role : cur.role,
    nameIssue: patch && patch.nameIssue !== undefined ? patch.nameIssue : cur.nameIssue,
    permissions: patch && patch.permissions !== undefined
      ? memberPermissions.normalize(patch.permissions) : cur.permissions
  }
  storage.set(KEY, next)
  return next
}

function hasProfile() {
  const p = getProfile()
  return !!p.name && !p.nameIssue
}

/** 头像上传到云存储，返回 fileID（可以直接给 <image src> 用） */
function uploadAvatar(filePath) {
  if (!cloud.enabled()) return Promise.reject(new Error('云端未启用'))
  cloud.init()

  const m = String(filePath).match(/\.[a-zA-Z0-9]+$/)
  const ext = m ? m[0] : '.png'
  const cloudPath = 'avatars/' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + ext

  return wx.cloud.uploadFile({ cloudPath, filePath }).then((res) => res.fileID)
}

module.exports = {
  getProfile,
  saveProfile,
  hasProfile,
  uploadAvatar
}
