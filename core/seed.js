// 示例数据：首次使用一键铺货，降低上手成本

const CATEGORIES = ['烤串', '饮品', '主食']

const GOODS = [
  { name: '烤肠', price: 500, cost: 200, unit: '根', stock: 40, cat: '烤串', favorite: true },
  { name: '炸串', price: 300, cost: 120, unit: '串', stock: 80, cat: '烤串', favorite: true },
  { name: '烤冷面', price: 1000, cost: 450, unit: '份', stock: 20, cat: '主食' },
  { name: '柠檬茶', price: 800, cost: 300, unit: '杯', stock: 30, cat: '饮品', favorite: true },
  { name: '冰粉', price: 600, cost: 200, unit: '碗', stock: 25, cat: '饮品' },
  { name: '矿泉水', price: 200, cost: 80, unit: '瓶', stock: 50, cat: '饮品' }
]

function demo() {
  return {
    categories: CATEGORIES,
    goods: GOODS
  }
}

module.exports = { demo }
