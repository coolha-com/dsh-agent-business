/**
 * 后台面板 ↔ 后端接口契约：
 * 面板里每个 api(...) 调用都必须有对应路由，否则点开就是 404。
 * 这类错误在 UI 里很难发现（错误被 catch 吞掉后显示"暂无数据"）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler } from '../lib/backend.js'

const here = dirname(fileURLToPath(import.meta.url))

function liveRuntime(dir) {
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
  return createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
}

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-panel-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('面板调用的管理端点都存在（不返回 NOT_FOUND）', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)
    const order = rt.ledger.createOrder({ client_order_id: 'pc-1', item_id: 'demo-ebook', quantity: 1 })
    const oid = order.order.order_id
    // 退款要求已支付：先走一遍收银台 + 回调
    const chk = rt.ledger.createCheckout({ order_id: oid })
    const ev = {
      event_id: 'evt-pc-1',
      checkout_id: chk.checkout.checkout_id,
      amount: order.order.total,
      currency: 'CNY',
      status: 'paid',
      occurred_at: '2026-12-13T10:00:00Z',
    }
    const { signEvent } = await import('../lib/payments.js')
    rt.ledger.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, rt.secret) } })
    const refund = rt.ledger.requestRefund({ order_id: oid, client_refund_id: 'pc-rf-1' })
    assert.ok(refund.ok, '退款申请应成功')

    const cases = [
      ['GET', '/overview'],
      ['GET', '/catalog'],
      ['GET', '/orders'],
      ['GET', '/checkouts'],
      ['GET', '/events'],
      ['GET', '/refunds'],
      ['GET', '/tickets'],
      ['GET', '/deliveries'],
      ['GET', '/disputes'],
      ['GET', '/audit'],
      ['GET', '/settings'],
      ['GET', '/setup'],
      ['GET', '/market'],
      ['POST', '/refresh'],
      ['POST', '/catalog/items', { name: 'panel item', price: '9.9' }],
      ['PATCH', '/catalog/items/demo-ebook', { price: '29.00', status: 'active' }],
      ['POST', `/orders/${oid}/ship`, { tracking_no: 'SF1', carrier: '顺丰' }],
      ['POST', `/orders/${oid}/confirm`],
      ['POST', `/orders/${oid}/confirm-bank-transfer`, { bank_ref: 'BR-1' }],
      ['POST', `/orders/${oid}/deliver-digital`],
      ['POST', `/refunds/${refund.refund.refund_id}/issue`],
      ['POST', `/refunds/${refund.refund.refund_id}/sync-refund`, {}],
      ['POST', '/catalog/upload-image', {}],
      ['POST', '/disputes/dsp_missing/mediate', { resolution: 'x' }],
      ['POST', '/disputes/dsp_missing/arbitrate', { ruling: 'seller' }],
      ['POST', '/tickets/tk_missing/close', { resolution: 'x' }],
      ['POST', '/settings', { mcp_enabled: true }],
      ['POST', '/settings/test-notify'],
      ['POST', '/market/list', {}],
      ['POST', '/market/verify', {}],
      ['POST', '/market/sync', {}],
      ['POST', '/market/unlist', {}],
      ['POST', '/setup/create', {}],
      ['POST', '/setup/alipay-test', {}],
      ['POST', '/cards/quote', { item_id: 'demo-ebook', quantity: 1 }],
      ['GET', '/export/orders.csv'],
      ['GET', '/export/refunds.csv'],
      ['GET', '/export/audit.csv'],
      ['GET', '/quotes'],
      ['POST', '/quotes/q_missing/counter', { price: '10.00' }],
      ['POST', '/quotes/q_missing/bind', {}],
      ['POST', `/orders/${oid}/sync-payment`, {}],
      ['POST', `/orders/${oid}/close-payment`, {}],
      ['GET', '/payments/alipay/return'],
      ['GET', '/cards/demo-ebook'],
      ['GET', '/cards/catalog.json'],
    ]

    for (const [method, path, payload] of cases) {
      const r = await h({ path, method, body: payload ? JSON.stringify(payload) : undefined })
      assert.notEqual(r.body?.code, 'NOT_FOUND', `${method} ${path} 没有对应路由（面板会显示"暂无数据"）`)
    }
  } finally {
    cleanup()
  }
})

test('面板 tab 与交互约束完整：6 个一级视图 + 二级分段 + 无重复入口/原生弹窗', () => {
  const src = readFileSync(join(here, '..', 'client.js'), 'utf8')

  // 收集 TAB_GROUPS 里声明的所有一级 tab id
  const groups = []
  const groupRe = /tabs:\s*\[([^\]]+)\]/g
  let m
  while ((m = groupRe.exec(src)) !== null) {
    for (const raw of m[1].split(',')) {
      const id = raw.trim().replace(/["']/g, '')
      if (id) groups.push(id)
    }
  }
  assert.deepEqual(groups, ['overview', 'catalog', 'orders', 'aftersales', 'audit', 'settings'])

  for (const id of groups) {
    assert.ok(src.includes(`${id}: "`), `tab ${id} 缺少中文标签`)
    assert.ok(src.includes(`NAV_ICON`) && src.includes(`${id}: "`), `tab ${id} 缺少图标`)
    if (id === 'settings') continue // settings 走 renderView 兜底分支
    assert.ok(src.includes(`view === "${id}"`), `tab ${id} 没有渲染分支`)
  }

  // 二级分段视图完整
  for (const sub of ['quotes', 'payments', 'deliveries', 'refunds', 'disputes', 'tickets', 'payment', 'autonomy', 'commerce', 'protocol']) {
    assert.ok(src.includes(`id: "${sub}"`), `缺少二级分段 ${sub}`)
  }

  // UX 约束：无阻塞式原生 window.confirm，无顶栏重复「完成接入」入口
  assert.equal(src.includes('window.confirm('), false, '不应使用原生 window.confirm，请使用 InlineConfirm')
  assert.equal(src.includes('"完成接入"'), false, '顶栏不应重复放置「完成接入」主按钮')
})

test('DSH 0.4.1 客户端契约：Guide BrandIcon 遵循 size、注册 tab/title 双插槽、使用 data-ds-dark-theme', async () => {
  const src = readFileSync(join(here, '..', 'client.js'), 'utf8')
  assert.ok(src.includes('body[data-ds-dark-theme] .mam-panel'))
  assert.equal(src.includes('@media (prefers-color-scheme: dark)'), false, 'client.js 不应按 OS 暗色无条件覆盖 DSH 宿主主题')
  assert.ok(src.includes('sidebar.right.pane.tab.title'))
  assert.ok(src.includes('icon: BrandIcon'))

  const vm = await import('node:vm')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { loaded = mod },
      },
    },
    document: { baseURI: 'https://dsh.local/' },
    sessionStorage: { getItem: () => '', setItem() {}, removeItem() {} },
    console,
  }
  vm.runInNewContext(src, sandbox, { filename: 'client.js' })
  assert.ok(loaded && typeof loaded.factory === 'function')

  const Fragment = Symbol('Fragment')
  const fakeReact = {
    Fragment,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useEffect: () => {},
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
  }
  const mod = loaded.factory((id) => {
    if (id === 'react') return fakeReact
    throw new Error(`Unexpected require: ${id}`)
  })
  assert.equal(mod.name, 'dsh-agent-business')
  assert.deepEqual([...mod.inject], ['slots', 'sidebarRightTabs'])

  const tabDisposed = []
  const slotRegistered = []
  const slotDisposed = []
  const effects = []
  let tabDef = null
  const fakeCtx = {
    get: (name) => (name === 'sidebarRightTabs'
      ? {
          register: (def) => {
            tabDef = def
            return () => tabDisposed.push(def.id)
          },
        }
      : undefined),
    slots: {
      inject: (slotName, cb) => cb(),
      register: (spec, comp) => {
        slotRegistered.push({ spec, comp })
        return () => slotDisposed.push(spec.name)
      },
    },
    effect: (fn, label) => {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
  }

  mod.apply(fakeCtx)
  assert.equal(effects.length, 3)
  assert.ok(tabDef)
  assert.equal(typeof tabDef.guide[0].icon, 'function')

  // BrandIcon 遵循 DSH 0.4.1 IconProps.size，未挂载面板样式前也不溢出 26px 胶囊
  const icon22 = tabDef.guide[0].icon({ size: 22 })
  assert.equal(icon22.type, 'img')
  assert.equal(icon22.props.width, 22)
  assert.equal(icon22.props.height, 22)
  assert.equal(icon22.props.style.width, '22px')
  assert.equal(icon22.props.style.height, '22px')

  const bodySlot = slotRegistered.find((s) => s.spec.name === 'sidebar.right.pane.tab')
  const titleSlot = slotRegistered.find((s) => s.spec.name === 'sidebar.right.pane.tab.title')
  assert.ok(bodySlot && typeof bodySlot.comp === 'function')
  assert.ok(titleSlot && typeof titleSlot.comp === 'function')

  const titleEl = titleSlot.comp({ useTabInfo: () => ({ tab: { title: '商家后台' } }) })
  assert.equal(titleEl.type, Fragment)
  assert.equal(titleEl.children[0].props.size, 16)
  assert.equal(titleEl.children[1].children[0], '商家后台')

  // 全部 3 个 effect disposer 正常卸载
  for (const e of effects) e.dispose()
  assert.deepEqual(tabDisposed, ['dsh-agent-business-admin'])
  assert.deepEqual(slotDisposed, ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
})
