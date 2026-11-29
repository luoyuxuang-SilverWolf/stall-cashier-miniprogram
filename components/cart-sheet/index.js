Component({
  options: {
    addGlobalClass: true
  },

  properties: {
    show: { type: Boolean, value: false },
    items: { type: Array, value: [] },
    count: { type: Number, value: 0 },
    amountText: { type: String, value: '0.00' },
    discountText: { type: String, value: '' }
  },

  methods: {
    noop() {},

    onClose() {
      this.triggerEvent('close')
    },

    onClear() {
      this.triggerEvent('clear')
    },

    onInc(e) {
      this.triggerEvent('inc', { key: e.currentTarget.dataset.key })
    },

    onDec(e) {
      this.triggerEvent('dec', { key: e.currentTarget.dataset.key })
    },

    onEdit(e) {
      this.triggerEvent('edit', { key: e.currentTarget.dataset.key })
    },

    onSubmit() {
      if (!this.data.items.length) return
      this.triggerEvent('submit')
    }
  }
})
