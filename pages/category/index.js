const store = require('../../core/store')
const access = require('../../core/access')
const sync = require('../../core/sync')

Page({
  data: {
    list: [],
    empty: false,
    total: 0
  },

  onShow() {
    if (!access.guard('manageCategory', '店长未开放分类管理权限')) {
      wx.navigateBack()
      return
    }
    this.reload()
  },

  reload() {
    const s = store.getState()
    const counts = {}

    s.goods.forEach((g) => {
      counts[g.categoryId] = (counts[g.categoryId] || 0) + 1
    })

    const n = s.categories.length

    this.setData({
      list: s.categories.map((c, i) => ({
        id: c.id,
        name: c.name,
        count: counts[c.id] || 0,
        isFirst: i === 0,
        isLast: i === n - 1,
        canDelete: c.id !== 'cat_default',
        syncError: c.syncError || ''
      })),
      empty: n === 0,
      total: n
    })
  },

  onAdd() {
    const self = this
    wx.showModal({
      title: '新建分类',
      editable: true,
      placeholderText: '比如：饮品',
      success(res) {
        if (!res.confirm) return
        const name = String(res.content || '').trim()
        if (!name) {
          wx.showToast({ title: '没输入名字', icon: 'none' })
          return
        }
        const existed = store.getState().categories.filter((c) => c.name === name)[0]
        if (existed) {
          wx.showToast({ title: '已经有这个分类了', icon: 'none' })
          return
        }
        store.addCategory(name)
        store.flush()
        if (sync.ready()) sync.pushOnce()
        self.reload()
        wx.showToast({ title: '已添加', icon: 'none' })
      }
    })
  },

  onRename(e) {
    const id = e.currentTarget.dataset.id
    const cur = e.currentTarget.dataset.name
    const self = this

    wx.showModal({
      title: '改分类名',
      content: '现在叫「' + cur + '」',
      editable: true,
      placeholderText: '输入新的名字',
      success(res) {
        if (!res.confirm) return
        const name = String(res.content || '').trim()
        if (!name) {
          wx.showToast({ title: '没输入名字', icon: 'none' })
          return
        }
        store.renameCategory(id, name)
        store.flush()
        if (sync.ready()) sync.pushOnce()
        self.reload()
        wx.showToast({ title: '已改名', icon: 'none' })
      }
    })
  },

  onDelete(e) {
    const id = e.currentTarget.dataset.id
    const name = e.currentTarget.dataset.name
    const count = Number(e.currentTarget.dataset.count) || 0
    const self = this

    if (count === 0) {
      wx.showModal({
        title: '删除「' + name + '」',
        content: '删除后不可恢复。',
        confirmColor: '#E5484D',
        success(res) {
          if (!res.confirm) return
          store.removeCategory(id)
          store.flush()
          if (sync.ready()) sync.pushOnce()
          self.reload()
        }
      })
      return
    }

    wx.showModal({
      title: '删除「' + name + '」',
      content: '这个分类下还有 ' + count + ' 个商品，怎么处理？',
      confirmText: '只删分类',
      cancelText: '商品也删',
      success(res) {
        if (res.confirm) {
          store.removeCategory(id)
        } else if (res.cancel) {
          store.removeCategoryWithGoods(id)
        } else {
          return
        }
        store.flush()
        if (sync.ready()) sync.pushOnce()
        self.reload()
        wx.showToast({ title: '已删除', icon: 'none' })
      }
    })
  },

  onMove(e) {
    const id = e.currentTarget.dataset.id
    const dir = Number(e.currentTarget.dataset.dir)
    if (store.moveCategory(id, dir)) {
      store.flush()
      if (sync.ready()) sync.pushOnce()
      this.reload()
    }
  }
})
