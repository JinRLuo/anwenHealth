Component({
  properties: {
    visits: { type: Array, value: [] },
    compact: { type: Boolean, value: false }
  },

  methods: {
    openVisit(event) {
      const id = event.currentTarget.dataset.id
      wx.navigateTo({ url: '/pages/visit/index?id=' + encodeURIComponent(id) })
    }
  }
})
