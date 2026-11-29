// 店员权限白名单。缺省值兼容旧成员已能查看的成本和库存流水。
const DEFAULTS = Object.freeze({
  createProduct: false,
  editProduct: false,
  deleteProduct: false,
  manageShelf: false,
  restock: false,
  stocktake: false,
  manageCost: false,
  manageCategory: false,
  manageTracking: false,
  viewCost: true,
  viewMovements: true
})

function normalize(value) {
  const input = value && typeof value === 'object' ? value : {}
  const result = {}
  Object.keys(DEFAULTS).forEach((key) => {
    result[key] = typeof input[key] === 'boolean' ? input[key] : DEFAULTS[key]
  })
  return result
}

function allows(member, key) {
  if (member && member.role === 'owner') return true
  return normalize(member && member.permissions)[key] === true
}

module.exports = { DEFAULTS, normalize, allows }
