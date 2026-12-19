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

test('微信编译器处理所有 WXML 和 WXSS，执行各页模板并检查跨月住院卡片', {
  skip: !process.env.WECHAT_COMPILER_DIR && !fs.existsSync(path.join(bin, 'wcc')) && '本机未发现微信模板编译器'
}, () => {
  const run = (tool, args) => execFileSync(path.join(bin, tool), args, {
    cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  })
  const output = run('wcc', files('wxml'))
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
    if (name === 'components/visit-list/index') {
      const content = JSON.stringify(tree)
      assert.match(content, /12月2日出院/)
      assert.match(content, /消化内科/)
    }
    if (name === 'pages/review/index') {
      const review = {
        ...state, ready: true, imagePath: 'local.png', recognizedText: '仅供对照的样本文字',
        form: { title: '门诊病历', type: '病历', org: '示例医院', dept: '内科', date: '2025-04-09' },
        autoFields: { title: true, type: true, org: true, dept: true, date: true }, autoCount: 5
      }
      const collapsed = JSON.stringify(render(review, {}))
      assert.match(collapsed, /已自动填入 5 项/)
      assert.match(collapsed, /清除自动填入/)
      assert.match(collapsed, /示例医院/)
      assert.doesNotMatch(collapsed, /仅供对照的样本文字/)
      assert.match(JSON.stringify(render({ ...review, showText: true }, {})), /仅供对照的样本文字/)
    }
  }
})
