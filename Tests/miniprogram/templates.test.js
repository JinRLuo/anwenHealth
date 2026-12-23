const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')

const root = path.resolve(__dirname, '../../miniprogram')
const bin = process.env.WECHAT_COMPILER_DIR ||
  '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec'
const app = require('../../miniprogram/app.json')
const routes = [...app.pages, 'components/visit-list/index']
const files = ext => routes.map(name => './' + name + '.' + ext)
const assets = name => assert.ok(fs.existsSync(path.join(root, name)), '缺少文件 ' + name)
const definitions = new Map()

test('页面、组件、事件、导航和静态资源引用完整', () => {
  for (const tab of app.tabBar.list) {
    assets(tab.iconPath)
    assets(tab.selectedIconPath)
    assert.ok(app.pages.includes(tab.pagePath))
  }
  for (const name of routes) {
    const base = path.join(root, name)
    for (const ext of ['json', 'js', 'wxss', 'wxml']) assets(name + '.' + ext)
    const config = require(base + '.json')
    for (const reference of Object.values(config.usingComponents || {})) {
      assert.ok(routes.includes(reference.slice(1)))
    }
    global.Page = global.Component = def => definitions.set(name, def)
    require(base + '.js')
    const def = definitions.get(name)
    const source = fs.readFileSync(base + '.js', 'utf8')
    const template = fs.readFileSync(base + '.wxml', 'utf8')
    for (const [, handler] of template.matchAll(/\b(?:bind|catch)\w+="(\w+)"/g)) {
      assert.equal(typeof (def.methods || def)[handler], 'function', name + ' 缺少 ' + handler)
    }
    for (const [asset] of template.matchAll(/\/assets\/[a-zA-Z0-9-]+\.svg/g)) assets(asset)
    for (const [route] of source.matchAll(/pages\/[a-z-]+\/index/g)) {
      assert.ok(app.pages.includes(route), route)
    }
  }
})

const providerNames = /阿里云|通义|千问|百炼|qwen|dashscope/i

test('隐私说明告知自动识别和全文处理，不展示服务商或技术细节', t => {
  const { entry } = require('../../miniprogram/services/cloud-entry')
  global.wx = { showModal: t.mock.fn() }
  t.after(() => { delete global.wx })
  entry.privacy()
  const { content, showCancel } = wx.showModal.mock.calls[0].arguments[0]
  assert.match(content, /自动上传.*加密存储.*最近删除/)
  assert.match(content, /新上传的图片和 PDF 会自动识别关键信息并填入待整理草稿.*全文不存入档案/)
  assert.doesNotMatch(content, /第三方|关闭/)
  assert.doesNotMatch(content, providerNames)
  assert.doesNotMatch(content, /OCR|OSS|私有存储|服务器/)
  assert.equal(showCancel, false)
})

test('微信编译器处理所有 WXML 和 WXSS，执行各页模板并检查跨月住院卡片', {
  skip: !process.env.WECHAT_COMPILER_DIR && !fs.existsSync(path.join(bin, 'wcc')) && '本机未发现微信模板编译器'
}, () => {
  const run = (tool, args) => execFileSync(path.join(bin, tool), args, {
    cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  })
  const output = run('wcc', [...files('wxml'), './components/cloud-entry.wxml'])
  assert.ok(run('wcsc', ['-lc', './app.wxss', ...files('wxss')]).length)
  const context = { window: {}, console: { log(error) { throw error } } }
  vm.runInNewContext(output, context)
  const row = {
    id: 'v1', monthLabel: '2026年11月', monthCount: 1, monthEnd: true, day: '26',
    weekday: '周四', kind: '住院', org: '测试医院', dept: '消化内科',
    moment: '入院', stayLabel: '12月2日出院', summary: '病历 · 1 份'
  }
  for (const name of routes) {
    const render = context.$gwx('./' + name + '.wxml')
    const def = definitions.get(name)
    const state = def.data || { visits: [row], compact: false }
    const tree = render(state, {})
    assert.ok(tree.children.length > 0, name)
    assert.doesNotMatch(JSON.stringify(tree), /本人档案|云端保存|隐私与数据/)
    if (['pages/home/index', 'pages/me/index', 'pages/archive/index'].includes(name)) {
      for (const [step, label] of [['loading', '加载中'], ['legacy', '同意并迁移'], ['error', '重新读取']]) {
        const gate = JSON.stringify(render({ ...state, cloudStep: step, cloudMessage: '加载中', legacy: { visits: 2, docs: 4 } }, {}))
        assert.ok(gate.includes(label), name + ' ' + step)
        assert.doesNotMatch(gate, /同意并登录|开启自动识别|仅登录，手动整理/)
        assert.doesNotMatch(gate, /最近就诊|已归档资料|记就诊/)
      }
      for (const handler of ['connect', 'migrate', 'skipMigration', 'privacy']) assert.equal(typeof def[handler], 'function')
    }
    if (name === 'pages/me/index') {
      assert.doesNotMatch(JSON.stringify(render({ ...state, cloud: true }, {})), /上传后自动识别|changeRecognition|wx-switch/)
      for (const failed of [false, true]) {
        const content = JSON.stringify(render({ ...state, failed }, {}))
        assert.match(content, /"openType":"share"/)
        assert.match(content, /分享小程序给朋友/)
        assert.match(content, /"openType":"feedback"/)
        assert.match(content, /意见反馈/)
        assert.doesNotMatch(content, /只发送小程序卡片|不包含你的档案/)
        assert.match(content, /隐私说明/)
        if (!failed) assert.match(content, /500 MB/)
        assert.doesNotMatch(content, /加密存入|阿里云|服务器/)
      }
    }
    if (name === 'pages/home/index') {
      const preview = JSON.stringify(render({ ...state, timelinePreview: true, recent: [row] }, {}))
      assert.match(preview, /分享小程序不会发送个人档案/)
      assert.doesNotMatch(preview, /最近就诊|测试医院|wx-button|visit-list/)
      assert.match(JSON.stringify(tree), /最近就诊/)
      assert.match(JSON.stringify(tree), /微信聊天.*拍照.*相册/)
      assert.match(JSON.stringify(render({ ...state, cloud: true }, {})), /最多 9 份.*自动识别并填入草稿/)
      assert.doesNotMatch(JSON.stringify(render({ ...state, cloud: true }, {})), /第三方/)
    }
    if (name === 'pages/import/index') {
      const content = JSON.stringify(tree)
      assert.match(content, /微信聊天.*拍照.*相册/)
      assert.match(content, /10 MB/)
      assert.match(JSON.stringify(render({ ...state, cloud: true }, {})), /自动识别并填入草稿.*50 页/)
      assert.doesNotMatch(JSON.stringify(render({ ...state, cloud: true }, {})), /第三方/)
      assert.doesNotMatch(content, /checkbox|同意|保存并核对|确认保存/)
      const file = { title: '示例.pdf', pdf: true }
      const uploading = JSON.stringify(render({ ...state, phase: 'uploading', file }, {}))
      assert.match(uploading, /正在上传/)
      assert.doesNotMatch(uploading, /微信聊天|重新上传/)
      assert.match(JSON.stringify(render({ ...state, phase: 'retry', file }, {})), /重新上传/)
      const rows = [
        { index: 0, title: '血常规', canOpen: true, label: '已自动填入 6 项' },
        { index: 1, title: '照片', error: '网络中断', label: '上传失败' }
      ]
      const batch = JSON.stringify(render({ ...state, rows, batchSize: 2, saved: 1, retryCount: 1, phase: 'complete' }, {}))
      assert.match(batch, /添加结果.*2 份.*已新增 1 份.*血常规.*已自动填入 6 项.*网络中断.*重新上传失败的 1 份.*继续添加/)
      const busy = JSON.stringify(render({ ...state, rows, batchSize: 2, recognizing: true, phase: 'uploading' }, {}))
      assert.match(busy, /跳过剩余识别/)
      assert.doesNotMatch(busy, /重新上传|继续添加/)
    }
    if (name === 'components/visit-list/index') {
      const content = JSON.stringify(tree)
      assert.match(content, /12月2日出院/)
      assert.match(content, /消化内科/)
      const checkup = JSON.stringify(render({
        visits: [{
          ...row, id: 'v2', kind: '体检', dept: '', stayLabel: '',
          tags: ['年度体检', '甲状腺'], note: '空腹采血复查'
        }],
        compact: false
      }, {}))
      assert.match(checkup, /checkup.*体检.*#年度体检.*#甲状腺.*空腹采血复查/)
    }
    if (name === 'pages/visit-edit/index') {
      const checkup = JSON.stringify(render({
        ...state,
        visit: { ...state.visit, kind: '体检', note: '医嘱说明', tags: ['年度体检'] },
        tagOptions: [{ name: '年度体检', selected: true }, { name: '复查', selected: false }]
      }, {}))
      assert.match(checkup, /门诊.*住院.*体检/)
      assert.match(checkup, /体检机构或医院.*体检日期.*关联标签.*年度体检.*备注.*医嘱说明/)
    }
    if (name === 'pages/visit/index') {
      const checkup = JSON.stringify(render({
        ...state,
        visit: { id: 'v2', kind: '体检', org: '安和体检中心', dept: '', start: '2026-12-10', time: '08:30', tags: ['年度体检'], note: '空腹采血' }
      }, {}))
      assert.match(checkup, /checkup.*安和体检中心.*年度体检.*备注.*空腹采血/)
    }
    if (name === 'pages/archive/index') {
      const closed = JSON.stringify(render({ ...state, tags: [] }, {}))
      assert.match(closed, /toggleTags.*全部标签/)
      const emptyPanel = JSON.stringify(render({ ...state, tags: [], tagsOpen: true }, {}))
      assert.match(emptyPanel, /还没有标签/)
      const timeline = JSON.stringify(render({ ...state, tags: ['年度体检', '复查'], tag: '年度体检', tagsOpen: true, filtered: true, total: 1 }, {}))
      assert.match(timeline, /chooseTag.*全部标签.*#年度体检.*#复查/)
    }
    if (name === 'pages/review/index') {
      const review = {
        ...state, ready: true, cloud: true, isImage: true, recognizedText: '仅供对照的样本文字',
        form: { title: '门诊病历', type: '病历', org: '示例医院', dept: '内科', date: '2025-04-09' },
        autoFields: { title: true, type: true, org: true, dept: true, date: true }, autoCount: 5
      }
      const initial = JSON.stringify(render({ ...state, ready: true, cloud: true, isImage: true }, {}))
      assert.match(initial, /智能识别并填入.*自动提取图片中的关键信息.*全文不存入档案/)
      assert.doesNotMatch(initial, /同意|授权|第三方/)
      const progress = JSON.stringify(render({ ...review, recognizing: true, showText: true }, {}))
      assert.match(progress, /正在智能识别并解析资料.*提取医院、科室、日期和检查名称等信息.*取消识别/)
      assert.doesNotMatch(progress, /点击即同意|重新识别|识别并填入|重试|仅供对照的样本文字|查看识别结果|第三方/)
      const collapsed = JSON.stringify(render(review, {}))
      assert.doesNotMatch(collapsed, /科室或检查名|examName/)
      for (const type of ['检查', '检验']) {
        const report = JSON.stringify(render({
          ...review, form: { ...review.form, type, examName: '示例项目' }, autoFields: { examName: true }
        }, {}))
        assert.match(report, new RegExp(type + '名称.*自动填入.*示例项目.*科室'))
      }
      assert.match(collapsed, /重新识别/)
      const pdf = JSON.stringify(render({ ...review, isImage: false }, {}))
      assert.match(pdf, /重新识别.*PDF 原件.*关键信息/)
      assert.doesNotMatch(pdf, /仅支持图片|请手动填写|第三方/)
      for (const variant of [{ cloud: false }, { cloud: false, isImage: false }]) {
        const manual = JSON.stringify(render({ ...review, ...variant }, {}))
        assert.doesNotMatch(manual, /智能识别|正在智能识别|第三方|取消识别/)
        assert.doesNotMatch(manual, providerNames)
      }
      assert.doesNotMatch(collapsed, /checkbox|勾选/)
      assert.match(collapsed, /稍后整理.*确认归档/)
      assert.match(collapsed, /已自动填入 5 项/)
      assert.match(collapsed, /清除自动填入/)
      assert.match(collapsed, /示例医院/)
      const matched = JSON.stringify(render({
        ...review, visitMode: 'auto', form: { ...review.form, visitId: 'v1' }, visitText: '示例医院 · 内科'
      }, {}))
      assert.match(matched, /已自动匹配.*示例医院 · 内科/)
      assert.doesNotMatch(matched, /关联到匹配的就诊|手动选择|将新建门诊/)
      const create = JSON.stringify(render({ ...review, visitMode: 'auto', willCreate: true }, {}))
      assert.match(create, /将新建门诊.*确认归档时会按资料日期新建门诊并关联/)
      const createCheckup = JSON.stringify(render({ ...review, visitMode: 'auto', willCreate: true, createKind: '体检' }, {}))
      assert.match(createCheckup, /将新建体检.*确认归档时会按资料日期新建体检并关联/)
      assert.doesNotMatch(create, /已自动匹配|补全医院/)
      assert.doesNotMatch(collapsed, /仅供对照的样本文字/)
      assert.match(JSON.stringify(render({ ...review, showText: true }, {})), /仅供对照的样本文字/)
      const org = { key: 'org', name: '医院或机构', value: '示例医院' }
      const expanded = JSON.stringify(render({ ...review, showText: true, suggestions: [org] }, {}))
      assert.match(expanded, /医院或机构.*示例医院.*仅供对照的样本文字/)
      assert.match(collapsed, /仅覆盖识别到的字段/)
      assert.doesNotMatch(collapsed + expanded, /采用|useField|field-suggestion|仅供对照"/)
      const retryFailed = JSON.stringify(render({ ...review, ocrError: '识别超时' }, {}))
      assert.match(retryFailed, /重试智能识别.*本次未更新表单.*上次识别结果/)
      assert.doesNotMatch(initial + progress + collapsed + expanded + retryFailed, providerNames)
      const missing = JSON.stringify(render({
        ...review, form: { ...review.form, org: state.unspecified },
        autoFields: { title: true, type: true, dept: true, date: true }, autoCount: 4, orgMissing: true
      }, {}))
      assert.match(missing, /本次未识别到医院或机构/)
      assert.doesNotMatch(missing, /示例医院/)
    }
    if (name === 'pages/space/index') {
      const free = JSON.stringify(render({ ...state, purchasable: true }, {}))
      assert.match(free, /500 MB/)
      assert.match(free, /200 MB/)
      assert.match(free, /20 GB/)
      assert.match(free, /首年优惠/)
      assert.match(free, /"openType":"share"/)
      const member = JSON.stringify(render({ ...state, member: true, memberUntilText: '2027-12-23', quotaText: '20 GB', purchasable: false }, {}))
      assert.match(member, /2027-12-23 到期/)
      assert.match(member, /邀请好友免费扩容/)
      assert.doesNotMatch(member, /延会员|延长会员/)
      assert.match(member, /会员购买即将开放/)
      const over = JSON.stringify(render({ ...state, overQuota: true, invitePending: true }, {}))
      assert.match(over, /原有资料仍可正常查看和导出/)
      assert.match(over, /上传首份资料后/)
    }
  }
})
