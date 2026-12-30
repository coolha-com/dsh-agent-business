/**
 * P0/P1/P2 全量安全加固回归测试（对应云端 DSH 商家安全审计 14 项修复）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler, paymentWebhook, registerBackendApi } from '../lib/backend.js'
import { authorize, clientIpOf } from '../lib/auth.js'
import { checkRate, resetRateLimit } from '../lib/ratelimit.js'
import { assertSafeOutboundUrl } from '../lib/net-safety.js'
import { approvalFor } from '../lib/ledger.js'
import { signEvent } from '../lib/payments.js'
import { createUtpRestHandler } from '../lib/storefront-protocol.js'
import { notifyMerchant } from '../lib/autonomy.js'
import { verifyNotifySignature } from '../lib/wechatpay.js'
import { directoryRequest } from '../extensions/agentbus-connector/index.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixtureRaw = () => JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sec-hard-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function makeRt(dir, mutate) {
  const raw = fixtureRaw()
  if (mutate) mutate(raw)
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
  return createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
}

test('P0 #1：paymentWebhook 拒绝未签名 JSON 伪造付款，正确签名可入账', async () => {
  await withTmp(async (dir) => {
    const rt = makeRt(dir)
    const ord = rt.ledger.createOrder({ client_order_id: 'sec-p0-1', item_id: 'demo-ebook', quantity: 1 })
    const chk = rt.ledger.createCheckout({ order_id: ord.order.order_id })
    const ev = {
      event_id: 'evt-fake-1',
      checkout_id: chk.checkout.checkout_id,
      amount: ord.order.total,
      currency: 'CNY',
      status: 'paid',
      occurred_at: new Date().toISOString(),
    }
    const forged = paymentWebhook(rt, { raw: JSON.stringify(ev), contentType: 'application/json', headers: {} })
    assert.equal(forged.status, 401)
    assert.equal(forged.body.code, 'EVENT_SIGNATURE_INVALID')
    assert.equal(rt.ledger.getOrder({ order_id: ord.order.order_id }).order.status, 'created')

    const valid = paymentWebhook(rt, {
      raw: JSON.stringify(ev),
      contentType: 'application/json',
      headers: { 'x-dsh-signature': signEvent(ev, rt.secret) },
    })
    assert.equal(valid.status, 200)
    assert.equal(rt.ledger.getOrder({ order_id: ord.order.order_id }).order.status, 'paid')
  })
})

test('P0 #2：管理面尾斜杠/双斜杠绕过、/catalog 与未知路径全部 fail-closed', () => {
  const cfg = { apiKey: 'k1', adminToken: 'adm-secret' }
  const remote = '203.0.113.5'
  for (const p of ['/overview/', '/orders/', '/settings/', '/refunds/rf_1/issue/', '/export/orders.csv/', '//orders', '/catalog', '/not-a-public-path']) {
    const r = authorize({ path: p, method: 'GET', remote, headers: {} }, cfg)
    assert.equal(r.ok, false, `${p} 不应匿名放行`)
    assert.ok(r.status === 401 || r.status === 403)
  }
  assert.equal(authorize({ path: '/catalog', method: 'GET', remote, headers: { authorization: 'Bearer adm-secret' } }, cfg).ok, true)
})

test('P0 #3：discount_amount 受折扣上限约束，买家不能自助锁定议价条款', async () => {
  await withTmp(async (dir) => {
    const rt = makeRt(dir, (raw) => {
      raw.capabilities.tools = [...(raw.capabilities.tools ?? []), 'counter_offer_quote']
    })
    // demo-ebook 199.00, max_discount_pct 默认 10%
    const badQuote = rt.ledger.calculateQuote({ item_id: 'demo-ebook', quantity: 1, discount_amount: '198.99' })
    assert.equal(badQuote.ok, false)
    assert.equal(badQuote.code, 'DISCOUNT_EXCEEDS_LIMIT')

    const badOrder = rt.ledger.createOrder({ client_order_id: 'disc-1', item_id: 'demo-ebook', quantity: 1, discount_amount: '100.00' })
    assert.equal(badOrder.ok, false)
    assert.equal(badOrder.code, 'DISCOUNT_EXCEEDS_LIMIT')

    // 买家出价后不可直接 bindQuote
    const q = rt.ledger.requestQuote({ client_quote_id: 'qb-1', item_id: 'demo-ebook', quantity: 1, target_price: '0.01' })
    rt.ledger.counterOfferQuote({ quote_id: q.quote.quote_id, price: '0.01', side: 'buyer' })
    const selfBind = rt.ledger.bindQuote({ quote_id: q.quote.quote_id })
    assert.equal(selfBind.ok, false)
    assert.equal(selfBind.code, 'NEGOTIATE.QUOTE.NOT_OPEN')

    // 外部 UTP REST 强制 side='buyer' 且不开放 bind_quote
    process.env.DSH_MERCHANT_API_KEY = 'sec-key-p03'
    try {
      const utp = createUtpRestHandler(rt)
      const spoof = await utp({
        path: '/negotiate/counter-offer',
        method: 'POST',
        headers: { authorization: 'Bearer sec-key-p03' },
        body: JSON.stringify({ quote_id: q.quote.quote_id, price: '0.01', side: 'seller' }),
      })
      assert.equal(spoof.status, 200)
      assert.equal(spoof.body.round.side, 'buyer')

      const bindRoute = await utp({
        path: '/negotiate/binding',
        method: 'POST',
        headers: { authorization: 'Bearer sec-key-p03' },
        body: JSON.stringify({ quote_id: q.quote.quote_id }),
      })
      assert.equal(bindRoute.status, 404)
    } finally {
      delete process.env.DSH_MERCHANT_API_KEY
    }
  })
})

test('P0 #4：外部协议面订单/支付/交付查询鉴权且强制脱敏 PII', async () => {
  await withTmp(async (dir) => {
    const rt = makeRt(dir)
    const ord = rt.ledger.createOrder({
      client_order_id: 'pii-ext-1',
      item_id: 'demo-ebook',
      quantity: 1,
      buyer: { name: '张三丰', contact: '13800138000', ip_hash: 'deadbeef' },
    })
    const oid = ord.order.order_id
    const utp = createUtpRestHandler(rt)
    delete process.env.DSH_MERCHANT_API_KEY
    assert.equal((await utp({ path: '/purchase/query', method: 'GET', query: { order_id: oid } })).status, 503)
    assert.equal((await utp({ path: '/pay/query', method: 'GET', query: { order_id: oid } })).status, 503)
    assert.equal((await utp({ path: '/fulfill/status', method: 'GET', query: { order_id: oid } })).status, 503)

    process.env.DSH_MERCHANT_API_KEY = 'sec-key-p04'
    try {
      const got = await utp({
        path: '/purchase/query',
        method: 'GET',
        headers: { authorization: 'Bearer sec-key-p04' },
        query: { order_id: oid },
      })
      assert.equal(got.status, 200)
      assert.equal(got.body.order.buyer.ip_hash, undefined)
      assert.equal(JSON.stringify(got.body).includes('13800138000'), false)
      assert.equal(JSON.stringify(got.body).includes('张三丰'), false)
    } finally {
      delete process.env.DSH_MERCHANT_API_KEY
    }
  })
})

test('P1 #5/#7/#8：client.js 口令登录、Docker 部署文件、高危工具审批闸门', () => {
  const clientSrc = readFileSync(join(here, '..', 'client.js'), 'utf8')
  assert.ok(clientSrc.includes('dsh_admin_token'))
  assert.ok(clientSrc.includes('authorization: "Bearer "'))
  assert.ok(clientSrc.includes('登录商家后台'))

  const df = readFileSync(join(here, '..', 'deploy', 'Dockerfile'), 'utf8')
  assert.ok(df.includes('admin-page.mjs'))
  const dc = readFileSync(join(here, '..', 'deploy', 'docker-compose.yml'), 'utf8')
  assert.ok(dc.includes('./merchant.json:/app/merchant.json\n') || dc.includes('./merchant.json:/app/merchant.json\r\n'))

  for (const act of ['confirm_bank_transfer', 'arbitrate_dispute', 'mediate_dispute', 'merchant_update_item', 'merchant_add_item', 'bind_quote', 'merchant_market_list', 'merchant_market_unlist']) {
    assert.equal(approvalFor({}, act).needs, true, `${act} 必须需要审批`)
  }
})

test('P1 #6：runtime.onRefresh 支撑 bootstrap → live 热切换与 index.js 动态补注册', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hotreg-'))
  try {
    const rt = createRuntime({ baseDir: dir, config: { merchantFile: join(dir, 'merchant.json'), dataDir: join(dir, 'data') } })
    assert.equal(rt.mode, 'bootstrap')
    let fired = 0
    rt.onRefresh((r) => { if (r.mode === 'live') fired += 1 })
    const res = rt.bootstrapMerchant({ merchant: fixtureRaw(), save: true })
    assert.equal(res.ok, true)
    assert.equal(rt.mode, 'live')
    assert.equal(fired, 1)

    const idxSrc = readFileSync(join(here, '..', 'index.js'), 'utf8')
    assert.ok(idxSrc.includes('runtime.onRefresh'))
    assert.ok(idxSrc.includes('registerMissing'))
    assert.ok(idxSrc.includes('liveToolsRegistered'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1 #9：已取消订单收到延迟付款不自动交付，返回 ORDER_CLOSED_LATE_PAYMENT', async () => {
  await withTmp(async (dir) => {
    const rt = makeRt(dir)
    const ord = rt.ledger.createOrder({ client_order_id: 'late-1', item_id: 'demo-ebook', quantity: 1 })
    const oid = ord.order.order_id
    const chk = rt.ledger.createCheckout({ order_id: oid })
    assert.equal(rt.ledger.cancelOrder({ order_id: oid, reason: 'buyer left' }).ok, true)

    const ev = {
      event_id: 'evt-late-1',
      checkout_id: chk.checkout.checkout_id,
      amount: ord.order.total,
      currency: 'CNY',
      status: 'paid',
      occurred_at: new Date().toISOString(),
    }
    const res = rt.ledger.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, rt.secret) } })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'ORDER_CLOSED_LATE_PAYMENT')
    assert.equal(res.late_payment, true)
    assert.equal(rt.ledger.getOrder({ order_id: oid }).order.status, 'cancelled')
    assert.equal(rt.ledger.collections.deliveries.length, 0)
  })
})

test('P2 #10/#11/#12/#13/#14：反伪造 XFF、限流淘汰、SSRF、微信序列号、no-referrer 与畸形 URL 防护', async () => {
  // #10 XFF 防伪造 & 限流有界
  assert.equal(clientIpOf({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.0.0.1' }, '127.0.0.1'), '203.0.113.9')
  assert.equal(clientIpOf({ 'x-forwarded-for': '1.2.3.4' }, '198.51.100.7'), '198.51.100.7')
  resetRateLimit()
  for (let i = 0; i < 10_050; i++) checkRate('public', `198.51.${i >> 8}.${i & 255}`)
  assert.equal(checkRate('public', '203.0.113.50').ok, true)

  // #11 SSRF 拦截
  for (const bad of ['http://169.254.169.254/latest/meta-data/', 'http://100.100.100.200/', 'http://127.0.0.1:8080/', 'http://10.0.0.5/', 'http://localhost:3000/']) {
    assert.equal(assertSafeOutboundUrl(bad, { allowPrivate: false }).ok, false, bad)
  }
  assert.equal(assertSafeOutboundUrl('http://169.254.169.254/x', { allowPrivate: true }).ok, false)
  assert.equal(assertSafeOutboundUrl('http://127.0.0.1:3100/prepay', { allowPrivate: true }).ok, true)

  const nm = await notifyMerchant({ merchant: { dsh: { autonomy: { notify_webhook_url: 'http://169.254.169.254/hook', notify_events: ['stock.low'] } } }, secret: 's' }, { type: 'stock.low', title: 'x' })
  assert.equal(nm.sent, false)
  assert.equal(nm.reason, 'unsafe_url')
  await assert.rejects(() => directoryRequest('http://169.254.169.254', '/api/register'), /禁止/)

  // #12 微信序列号不匹配拒绝
  const kp = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = cryptoSign('RSA-SHA256', Buffer.from(`${ts}\nn1\n{}\n`, 'utf8'), kp.privateKey).toString('base64')
  assert.equal(
    verifyNotifySignature({
      headers: { 'wechatpay-timestamp': ts, 'wechatpay-nonce': 'n1', 'wechatpay-signature': sig, 'wechatpay-serial': 'BAD_SER' },
      rawBody: '{}',
      platformPublicKeyPem: kp.publicKey,
      expectedSerial: 'GOOD_SER',
    }).reason,
    'serial-mismatch',
  )

  // #13/#14 referrer-policy 与畸形 %ZZ
  await withTmp(async (dir) => {
    const rt = makeRt(dir)
    const h = createBackendHandler(rt)
    const ret = await h({ path: '/payments/alipay/return', method: 'GET', query: {} })
    assert.equal(ret.headers['referrer-policy'], 'no-referrer')

    const routes = new Map()
    registerBackendApi({ get: (n) => (n === 'webServer' ? { register: (d) => { routes.set(d.path, d.handler); return () => {} } } : undefined) }, rt)
    const call = (handler, url) => new Promise((resolve) => {
      const res = new EventEmitter()
      let status = 0
      res.writeHead = (c) => { status = c }
      res.end = () => resolve(status)
      handler({ url, method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res)
    })
    assert.equal(await call(routes.get('/shop'), '/shop/%ZZ'), 400)
    assert.equal(await call(routes.get('/dsh-agent-business-api'), '/dsh-agent-business-api/%ZZ'), 400)
  })
})
