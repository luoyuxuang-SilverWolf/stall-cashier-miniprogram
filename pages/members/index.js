const cloud = require('../../core/cloud')
const access = require('../../core/access')
const permissionModel = require('../../core/member-permissions')

const PERMISSION_GROUPS = [
  { title: '商品与分类', items: [
    { key: 'createProduct', name: '新建商品' },
    { key: 'editProduct', name: '编辑商品' },
    { key: 'deleteProduct', name: '删除商品' },
    { key: 'manageShelf', name: '上架／下架' },
    { key: 'manageCategory', name: '分类管理' },
    { key: 'manageTracking', name: '库存跟踪规则' }
  ] },
  { title: '库存与成本', items: [
    { key: 'restock', name: '商品入库', hint: '还需同时开放成本修改' },
    { key: 'stocktake', name: '商品盘点' },
    { key: 'manageCost', name: '成本修改／重估' },
    { key: 'viewCost', name: '查看成本毛利' },
    { key: 'viewMovements', name: '查看库存流水', hint: '保持原有查看范围' }
  ] }
]

Page({
  data: {
    loading: true,
    list: [],
    permissionGroups: PERMISSION_GROUPS,
    editingId: '',
    savingId: ''
  },

  onShow() {
    if (!access.guardOwner('仅店长可管理成员')) {
      wx.navigateBack()
      return
    }
    this.reload()
  },

  reload() {
    this.setData({ loading: true })
    cloud
      .call('shop', { action: 'members' })
      .then((members) => {
        this.setData({
          loading: false,
          savingId: '',
          list: (members || []).map((member) =>
            Object.assign({}, member, {
              avatarChar: member.name ? member.name.slice(0, 1) : '店',
              roleName: member.role === 'owner' ? '店长' : '店员',
              permissions: permissionModel.normalize(member.permissions)
            })
          )
        })
      })
      .catch((error) => {
        this.setData({ loading: false, savingId: '' })
        wx.showModal({
          title: '加载失败',
          content: String((error && error.message) || error),
          showCancel: false
        })
      })
  },

  onEditPermissions(e) {
    const id = e.currentTarget.dataset.id
    this.setData({ editingId: this.data.editingId === id ? '' : id })
  },

  onTogglePermission(e) {
    const memberId = e.currentTarget.dataset.id
    const key = e.currentTarget.dataset.key
    const allowed = Object.prototype.hasOwnProperty.call(permissionModel.DEFAULTS, key)
    const member = this.data.list.find((item) => item.id === memberId)
    if (!allowed || !member || member.role !== 'staff' || this.data.savingId) return
    const checked = e.detail.value === true
    if (key === 'restock' && checked && !member.permissions.manageCost) {
      wx.showToast({ title: '请先开启成本修改权限', icon: 'none' })
      this.reload()
      return
    }
    const patch = { [key]: checked }
    if (key === 'manageCost' && !checked) patch.restock = false
    this.setData({ savingId: memberId })
    cloud.call('shop', { action: 'updateMemberPermissions', memberId, permissions: patch })
      .then(() => this.reload())
      .catch((error) => {
        this.setData({ savingId: '' })
        wx.showModal({ title: '权限保存失败',
          content: String(error && error.message || error), showCancel: false })
        this.reload()
      })
  },

  onRemove(e) {
    const memberId = e.currentTarget.dataset.id
    const name = e.currentTarget.dataset.name || '这名店员'
    const self = this
    wx.showModal({
      title: '移除店员',
      content: '确定移除「' + name + '」吗？对方下次同步时会退出摊位。',
      confirmColor: '#E5484D',
      success(result) {
        if (!result.confirm) return
        wx.showLoading({ title: '移除中' })
        cloud
          .call('shop', { action: 'removeMember', memberId })
          .then(() => {
            wx.hideLoading()
            wx.showToast({ title: '已移除', icon: 'none' })
            self.reload()
          })
          .catch((error) => {
            wx.hideLoading()
            wx.showModal({
              title: '移除失败',
              content: String((error && error.message) || error),
              showCancel: false
            })
          })
      }
    })
  }
})
