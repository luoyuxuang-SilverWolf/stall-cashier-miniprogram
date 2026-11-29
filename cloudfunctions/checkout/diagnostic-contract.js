// 与客户端 core/diagnostic-contract.js 保持一致；由自动化测试校验两端契约。

function input() {
  return {
    items: [
      {
        goodsId: 'diag_a',
        name: '诊断商品A',
        unit: '件',
        price: 333,
        qty: 3,
        cost: 100,
        discountType: 'percent',
        discountValue: 90
      },
      {
        goodsId: 'diag_b',
        name: '诊断商品B',
        unit: '件',
        price: 1250,
        qty: 1,
        cost: null,
        discountType: 'deduct',
        discountValue: 50
      }
    ],
    orderDiscountType: 'deduct',
    orderDiscountValue: 123,
    roundOffRule: 'floor_yuan',
    paidAmount: 5000
  }
}

function summarize(result) {
  return {
    itemCount: result.itemCount,
    originalAmount: result.originalAmount,
    itemDiscount: result.itemDiscount,
    orderDiscount: result.orderDiscount,
    roundOff: result.roundOff,
    receivable: result.receivable,
    checksum: result.checksum,
    ok: result.ok
  }
}

module.exports = { input, summarize }
