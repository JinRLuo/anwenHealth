const { openTab, entry } = require('../../services/cloud-entry')
const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { today } = require('../../services/dates')
const { buildTimeline, buildDocuments, collectTags, periodLabel } = require('../../services/timeline')

const batchSize = 30
const initialFilters = { query: '', period: '', kindIndex: 0, tag: '', type: '全部' }

Page({
  ...entry,
  onShareAppMessage,
  data: {
    ...initialFilters,
    mode: 'timeline',
    kinds: ['全部类型', ...store.visitKinds],
    tags: [],
    types: ['全部', ...store.docTypes, '未关联'],
    asc: false,
    focusSearch: false,
    calendarOpen: false,
    tagsOpen: false,
    pickerDate: '',
    today: '',
    periodText: '',
    filtered: false,
    includesStay: false,
    pending: 0,
    unlinked: 0,
    rows: [],
    total: 0,
    failed: false
  },

  onShow() {
    this.reload()
  },

  reload() {
    return openTab(this, () => this.renderArchiveList())
  },

  renderArchiveList() {
    const app = getApp()
    const intent = app.globalData.archiveIntent
    app.globalData.archiveIntent = ''
    const patch = { failed: false, today: today(), focusSearch: intent === 'search' }
    if (intent) {
      Object.assign(patch, initialFilters, {
        mode: intent === 'timeline' ? 'timeline' : 'docs',
        type: intent === 'unlinked' ? '未关联' : '全部'
      })
    }
    try {
      this._visits = store.listVisits()
      this._docs = store.listDocs()
    } catch (_) {
      this._results = []
      this.setData({ failed: true, rows: [], total: 0 })
      return
    }
    const tags = collectTags(this._visits)
    patch.tags = tags
    if (!intent && this.data.tag && !tags.includes(this.data.tag)) patch.tag = ''
    patch.pending = this._docs.filter(doc => doc.status === 'todo').length
    patch.unlinked = this._docs.filter(doc => doc.status === 'ok' && !doc.visitId).length
    this.updateList(patch, intent ? 0 : this.data.rows.length)
    if (intent) wx.pageScrollTo({ scrollTop: 0, duration: 0 })
  },

  updateList(patch, previousLength = 0) {
    const { mode, kinds, kindIndex, tag, asc, query, period, type, today } = { ...this.data, ...patch }
    const timeline = mode === 'timeline'
    const kind = kindIndex ? kinds[kindIndex] : ''
    const results = timeline
      ? buildTimeline(this._visits, this._docs, { kind, tag, asc, query, period, today })
      : buildDocuments(this._visits, this._docs, { type, query })
    this._results = results
    this.setData({
      ...patch,
      calendarOpen: false,
      tagsOpen: false,
      pickerDate: period.length === 7 ? period + '-01' : period || today,
      periodText: periodLabel(period),
      filtered: Boolean(query.trim() || period || kind || tag || type !== '全部'),
      includesStay: Boolean(period && timeline && results.some(item =>
        item.kind === '住院' && !item.start.startsWith(period))),
      rows: results.slice(0, batchSize),
      total: results.length
    })

    // Preserve the expanded list when returning from a detail page. Keep each
    // view update bounded even if the archive has thousands of records.
    for (let i = batchSize; i < Math.min(previousLength, results.length); i += batchSize) {
      this.appendRows(i)
    }
  },

  appendRows(start) {
    const patch = {}
    this._results.slice(start, start + batchSize).forEach((item, i) => {
      patch['rows[' + (start + i) + ']'] = item
    })
    this.setData(patch)
  },

  onReachBottom() {
    this.loadMore()
  },

  loadMore() {
    if (this.data.rows.length < this.data.total) this.appendRows(this.data.rows.length)
  },

  switchMode(event) {
    const mode = event.currentTarget.dataset.mode
    if (mode !== this.data.mode) this.updateList({ ...initialFilters, mode, query: this.data.query })
  },

  search(event) {
    this.updateList({ query: event.detail.value })
  },

  blur() {
    if (this.data.focusSearch) this.setData({ focusSearch: false })
  },

  clearQuery() {
    this.updateList({ query: '', focusSearch: true })
  },

  toggleCalendar() {
    this.setData({ calendarOpen: !this.data.calendarOpen, tagsOpen: false })
  },

  toggleTags() {
    this.setData({ tagsOpen: !this.data.tagsOpen, calendarOpen: false })
  },

  choosePeriod(event) {
    const period = event.detail.value
    this.updateList({ period: event.currentTarget.dataset.month ? period.slice(0, 7) : period })
  },

  clearPeriod() {
    this.updateList({ period: '' })
  },

  chooseKind(event) {
    this.updateList({ kindIndex: Number(event.detail.value) })
  },

  chooseTag(event) {
    const tag = event.currentTarget.dataset.tag || ''
    this.updateList({ tag: tag === this.data.tag ? '' : tag })
  },

  sort() {
    this.updateList({ asc: !this.data.asc })
  },

  chooseType(event) {
    this.updateList({ type: event.currentTarget.dataset.type })
  },

  reset() {
    this.updateList(initialFilters)
  },

  unlinked() {
    this.updateList({ ...initialFilters, mode: 'docs', type: '未关联' })
    wx.pageScrollTo({ scrollTop: 0, duration: 0 })
  },

  createVisit() {
    wx.navigateTo({ url: '/pages/visit-edit/index' })
  },

  queue() {
    wx.navigateTo({ url: '/pages/queue/index' })
  },

  openDocument(event) {
    wx.navigateTo({ url: '/pages/document/index?id=' + encodeURIComponent(event.currentTarget.dataset.id) })
  },

  home() {
    wx.switchTab({ url: '/pages/home/index' })
  }
})
