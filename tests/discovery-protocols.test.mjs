import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import {
  UCP_SPEC_VERSION,
  UCP_LEGACY_VERSION,
  ACP_SPEC_VERSION,
  buildUcpProfile,
  buildAcpFeedItems,
  renderAcpFeedJsonl,
  buildAcpFeedJson,
  buildOpenApiSpec,
  buildLlmsTxt,
  buildRobotsTxt,
} from '../lib/discovery.js'
import {
  UCP_PROFILE_PATH,
  ACP_FEED_JSONL_PATH,
  ACP_FEED_JSON_PATH,
  OPENAPI_PATH,
  LLMS_TXT_PATH,
} from '../lib/constants.js'
import { buildAgentCard, buildEndpointInventory } from '../lib/a2a.js'
import { buildActProfile } from '../lib/act.js'
import { normalizeMerchant, validateMerchant } from '../lib/schema.js'
import { createRuntime } from '../lib/runtime.js'
import { registerBackendApi } from '../lib/backend.js'
import { protocolsOf, registerBody } from '../extensions/agentbus-connector/index.mjs'
import { renderStandaloneAdminHtml } from '../deploy/admin-page.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixtureRaw = () => JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
const withBase = (raw, url = 'https://shop.example.com') => {
  raw.dsh = { ...(raw.dsh ?? {}), agent: { ...(raw.dsh?.agent ?? {}), service_endpoint: url, public_base_url: url } }
  return raw
}

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-disc-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function invokeHandler(handler, url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const res = new EventEmitter()
    let statusCode = 0
    let headers = {}
    let body = ''
    res.writeHead = (code, hdrs) => { statusCode = code; headers = hdrs ?? {} }
    res.end = (buf) => {
      body = buf === undefined ? '' : String(buf)
      resolve({ statusCode, headers, body })
    }
    Promise.resolve(handler({ url, method, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res)).catch(reject)
  })
}

test('Google UCP Profile：2026-08-25 默认结构与 2026-01-11 兼容协商', () => {
  const baseRaw = withBase(fixtureRaw())
  const m = normalizeMerchant(baseRaw)
  const ucp = buildUcpProfile(m)

  assert.equal(ucp.ucp.version, UCP_SPEC_VERSION)
  assert.equal(UCP_SPEC_VERSION, '2026-08-25')
  assert.equal(ucp.conformance_status, 'self_declared_projection')
  assert.deepEqual(ucp.supported_versions, ['2026-08-25', '2026-01-11'])
  assert.ok(Array.isArray(ucp.ucp.services['dev.ucp.shopping']))
  const restSvc = ucp.ucp.services['dev.ucp.shopping'].find((s) => s.transport === 'rest')
  const a2aSvc = ucp.ucp.services['dev.ucp.shopping'].find((s) => s.transport === 'a2a')
  assert.equal(restSvc.schema, 'https://shop.example.com/openapi.json')
  assert.equal(a2aSvc.endpoint, 'https://shop.example.com/.well-known/agent-card.json')
  assert.equal(ucp.ucp.services['dev.ucp.shopping'].some((s) => s.transport === 'mcp'), false)
  assert.equal(ucp.protocol_compat.includes('mcp'), false)
  assert.ok(Array.isArray(ucp.ucp.capabilities['dev.ucp.shopping.catalog']))
  assert.ok(Array.isArray(ucp.ucp.capabilities['dev.ucp.shopping.checkout']))
  assert.ok(Array.isArray(ucp.ucp.capabilities['dev.ucp.shopping.fulfillment']))
  assert.equal(ucp.ucp.capabilities['dev.ucp.shopping.discount'], undefined)
  assert.deepEqual(ucp.ucp.payment_handlers, {})

  // 开启 MCP 与优惠券后同步出现
  baseRaw.dsh.mcp = { enabled: true }
  baseRaw.promotions = { coupons: [{ code: 'HI10', type: 'fixed', value: '10.00', active: true }] }
  const ucp2 = buildUcpProfile(normalizeMerchant(baseRaw))
  const mcpSvc = ucp2.ucp.services['dev.ucp.shopping'].find((s) => s.transport === 'mcp')
  assert.equal(mcpSvc.endpoint, 'https://shop.example.com/mcp')
  assert.equal(mcpSvc.protocol_version, '2025-11-25')
  assert.equal(ucp2.protocol_compat.includes('mcp'), true)
  assert.ok(Array.isArray(ucp2.ucp.capabilities['dev.ucp.shopping.discount']))

  // 显式请求旧版 2026-01-11 兼容结构
  const legacy = buildUcpProfile(normalizeMerchant(baseRaw), { ucpVersion: UCP_LEGACY_VERSION })
  assert.equal(legacy.ucp.version, '2026-01-11')
  assert.equal(legacy.ucp.services['dev.ucp.shopping'].rest.schema, 'https://shop.example.com/openapi.json')
  assert.equal(legacy.ucp.services['dev.ucp.shopping'].a2a.endpoint, 'https://shop.example.com/a2a')
  assert.equal(legacy.ucp.services['dev.ucp.shopping'].mcp.endpoint, 'https://shop.example.com/mcp')
  assert.ok(Array.isArray(legacy.ucp.capabilities))
  assert.ok(legacy.ucp.capabilities.some((c) => c.name === 'dev.ucp.shopping.catalog' && c.alias === 'catalog.search'))
  assert.ok(legacy.ucp.capabilities.some((c) => c.name === 'dev.ucp.shopping.discount'))
})

test('OpenAI ACP Product Feed：JSONL/JSON 格式、搜索/结账标记、过滤与隐私', () => {
  const raw = withBase(fixtureRaw())
  raw.catalog.push({
    item_id: 'hidden-item',
    name: '已下架测试商品',
    type: 'digital',
    price: { amount: '9.90', currency: 'CNY', pricing_type: 'fixed' },
    fulfillment: 'download',
    availability: { source: 'fixed', stock: 5 },
    status: 'inactive',
  })
  const m = normalizeMerchant(raw)
  const items = buildAcpFeedItems(m)
  assert.equal(items.length, 2) // 排除 inactive
  for (const it of items) {
    assert.equal(it.is_eligible_search, true)
    assert.equal(it.is_eligible_checkout, false)
    assert.equal(it.enable_search, true)
    assert.equal(it.enable_checkout, false)
    assert.ok(it.link.startsWith('https://shop.example.com/shop/'))
    assert.equal(it.url, it.link)
    assert.equal(typeof it.is_digital, 'boolean')
    assert.equal(typeof it.price_minor_units?.amount, 'number')
    assert.equal(it.price_minor_units?.currency, 'CNY')
    assert.ok(it.price.endsWith(' CNY'))
  }

  const phys = items.find((i) => i.item_id === 'demo-physical')
  assert.equal(phys.inventory_quantity, 3)
  assert.equal(phys.availability, 'in_stock')
  assert.equal(phys.is_digital, false)

  const ebook = items.find((i) => i.item_id === 'demo-ebook')
  assert.equal(ebook.is_digital, true)

  const jsonl = renderAcpFeedJsonl(m)
  const lines = jsonl.trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[0]).id, 'demo-ebook')

  const filtered = buildAcpFeedJson(m, { query: '电子书', limit: 1 })
  assert.equal(filtered.spec_version, ACP_SPEC_VERSION)
  assert.equal(filtered.count, 1)
  assert.equal(filtered.is_eligible_checkout, false)
  assert.equal(filtered.items[0].item_id, 'demo-ebook')

  // 隐藏库存时不暴露 inventory_quantity
  raw.dsh.privacy = { stock_display: 'hidden' }
  const hidden = buildAcpFeedItems(normalizeMerchant(raw)).find((i) => i.item_id === 'demo-physical')
  assert.equal(hidden.inventory_quantity, undefined)
})

test('OpenAPI 3.1、llms.txt、robots.txt 绝不暴露管理面接口', () => {
  const raw = withBase(fixtureRaw())
  const m = normalizeMerchant(raw)

  const oapi = buildOpenApiSpec(m)
  assert.equal(oapi.openapi, '3.1.0')
  const paths = Object.keys(oapi.paths)
  for (const pub of [UCP_PROFILE_PATH, ACP_FEED_JSONL_PATH, ACP_FEED_JSON_PATH, LLMS_TXT_PATH, '/.well-known/agent-card.json', '/.well-known/act-profile.json', '/utp/source/search']) {
    assert.ok(paths.includes(pub), `OpenAPI 缺少 ${pub}`)
  }
  for (const forbidden of ['/overview', '/settings', '/setup', '/export/', '/refunds']) {
    assert.equal(paths.some((p) => p.includes(forbidden)), false, `OpenAPI 不应暴露管理路径 ${forbidden}`)
  }

  const llms = buildLlmsTxt(m)
  assert.ok(llms.includes('# 联调演示店'))
  assert.ok(llms.includes('https://shop.example.com/shop/demo-ebook'))
  assert.ok(llms.includes('https://shop.example.com/.well-known/ucp'))
  assert.ok(llms.includes('https://shop.example.com/feeds/acp.jsonl'))
  assert.ok(llms.includes('https://shop.example.com/openapi.json'))
  assert.equal(llms.includes('/mcp'), false)

  const robots = buildRobotsTxt(m)
  assert.ok(robots.includes('User-Agent: OAI-SearchBot'))
  assert.ok(robots.includes('Allow: /shop'))
  assert.ok(robots.includes('Allow: /llms.txt'))
  assert.ok(robots.includes('Disallow: /admin'))
  assert.ok(robots.includes('Disallow: /dsh-agent-business-api/overview'))
})

test('A2A v1.0.0、端点清单与 ACT 2.1 CID 发现面同步', () => {
  const raw = withBase(fixtureRaw())
  const m = normalizeMerchant(raw)

  const card = buildAgentCard(m)
  assert.equal(card.protocolVersion, '1.0.0')
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC')
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0')
  assert.equal(card.supportedInterfaces[0].url, 'https://shop.example.com/a2a')
  assert.equal(card.capabilities.extendedAgentCard, true)

  const invPaths = buildEndpointInventory(m).endpoints.map((e) => e.path)
  for (const p of [UCP_PROFILE_PATH, ACP_FEED_JSONL_PATH, ACP_FEED_JSON_PATH, OPENAPI_PATH, LLMS_TXT_PATH]) {
    assert.ok(invPaths.includes(p), `端点清单缺少 ${p}`)
  }

  const act = buildActProfile(m)
  assert.equal(act.domains.CID.discovery_endpoints.ucp_profile, 'https://shop.example.com/.well-known/ucp')
  assert.equal(act.domains.CID.discovery_endpoints.acp_feed_jsonl, 'https://shop.example.com/feeds/acp.jsonl')
  assert.equal(act.domains.CID.discovery_endpoints.openapi, 'https://shop.example.com/openapi.json')
  assert.equal(act.domains.CID.discovery_endpoints.llms_txt, 'https://shop.example.com/llms.txt')
})

test('HTTP 路由挂载：/.well-known/ucp、/feeds/acp.{jsonl,json}、/openapi.json、/llms.txt（live / bootstrap / 405）', async () => {
  await withTmp(async (dir) => {
    const raw = fixtureRaw()
    const merchantFile = join(dir, 'merchant.json')
    writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    const routes = new Map()
    const fakeCtx = {
      get: (name) => (name === 'webServer' ? { register: (def) => { routes.set(def.path, def.handler); return () => {} } } : undefined),
    }
    registerBackendApi(fakeCtx, rt)

    const ucp = await invokeHandler(routes.get('/.well-known'), UCP_PROFILE_PATH)
    assert.equal(ucp.statusCode, 200)
    assert.equal(JSON.parse(ucp.body).ucp.version, UCP_SPEC_VERSION)

    const ucpLegacy = await invokeHandler(routes.get('/.well-known'), `${UCP_PROFILE_PATH}?version=2026-01-11`)
    assert.equal(ucpLegacy.statusCode, 200)
    assert.equal(JSON.parse(ucpLegacy.body).ucp.version, '2026-01-11')
    assert.ok(Array.isArray(JSON.parse(ucpLegacy.body).ucp.capabilities))

    const feedL = await invokeHandler(routes.get('/feeds'), ACP_FEED_JSONL_PATH)
    assert.equal(feedL.statusCode, 200)
    assert.ok(feedL.headers['content-type'].startsWith('application/x-ndjson'))
    assert.equal(feedL.body.trim().split('\n').length, 2)

    const feedJ = await invokeHandler(routes.get('/feeds'), `${ACP_FEED_JSON_PATH}?q=实物`)
    assert.equal(feedJ.statusCode, 200)
    assert.equal(JSON.parse(feedJ.body).count, 1)

    const feedPost = await invokeHandler(routes.get('/feeds'), ACP_FEED_JSONL_PATH, 'POST')
    assert.equal(feedPost.statusCode, 405)

    const oapi = await invokeHandler(routes.get(OPENAPI_PATH), OPENAPI_PATH)
    assert.equal(oapi.statusCode, 200)
    assert.equal(JSON.parse(oapi.body).openapi, '3.1.0')

    const llms = await invokeHandler(routes.get(LLMS_TXT_PATH), LLMS_TXT_PATH)
    assert.equal(llms.statusCode, 200)
    assert.ok(llms.headers['content-type'].startsWith('text/plain'))
    assert.ok(llms.body.includes('/.well-known/ucp'))

    // bootstrap 模式优雅返回 503
    const emptyDir = mkdtempSync(join(tmpdir(), 'dsh-disc-empty-'))
    try {
      const bootRt = createRuntime({ baseDir: emptyDir, config: { merchantFile: join(emptyDir, 'missing.json'), dataDir: join(emptyDir, 'data') } })
      const bootRoutes = new Map()
      registerBackendApi({ get: (name) => (name === 'webServer' ? { register: (def) => { bootRoutes.set(def.path, def.handler); return () => {} } } : undefined) }, bootRt)
      assert.equal((await invokeHandler(bootRoutes.get('/feeds'), ACP_FEED_JSONL_PATH)).statusCode, 503)
      assert.equal((await invokeHandler(bootRoutes.get(OPENAPI_PATH), OPENAPI_PATH)).statusCode, 503)
      assert.equal((await invokeHandler(bootRoutes.get(LLMS_TXT_PATH), LLMS_TXT_PATH)).statusCode, 503)
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
    }
  })
})

test('目录连接器与 schema：上报 act/ucp/acp、3D 分类与 protocol_bindings，面板展示新端点', () => {
  const raw = fixtureRaw()
  raw.market = {
    url: 'https://ai.coolha.com',
    offer_type: 'digital_saas',
    primary_category: 'digital_content',
    interaction_mode: 'direct_checkout',
  }
  assert.equal(validateMerchant(raw).ok, true)

  const bad = fixtureRaw()
  bad.market = { url: 'https://ai.coolha.com', offer_type: 'invalid_type' }
  assert.equal(validateMerchant(bad).ok, false)

  const m = normalizeMerchant(raw)
  const protos = protocolsOf(m)
  for (const p of ['dsh', 'a2a', 'utp', 'act', 'ucp', 'acp', 'gbz185']) {
    assert.ok(protos.includes(p), `protocolsOf 缺少 ${p}`)
  }
  assert.equal(protos.includes('mcp'), false)

  const body = registerBody({
    merchant: m,
    storefrontUrl: 'https://shop.example.com',
    agentEndpointUrl: 'https://shop.example.com/.well-known/agent-description.json',
  })
  assert.equal(body.offer_type, 'digital_saas')
  assert.equal(body.primary_category, 'digital_content')
  assert.equal(body.interaction_mode, 'direct_checkout')
  assert.equal(body.protocol_bindings.ucp, 'https://shop.example.com/.well-known/ucp')
  assert.equal(body.protocol_bindings.acp_feed, 'https://shop.example.com/feeds/acp.jsonl')
  assert.equal(body.protocol_bindings.act, 'https://shop.example.com/.well-known/act-profile.json')
  assert.equal(body.protocol_bindings.openapi, 'https://shop.example.com/openapi.json')
  assert.equal(body.protocol_bindings.llms_txt, 'https://shop.example.com/llms.txt')
  assert.equal(body.protocol_bindings.mcp, undefined)

  const clientSrc = readFileSync(join(here, '..', 'client.js'), 'utf8')
  const admHtml = renderStandaloneAdminHtml()
  for (const label of ['Google UCP Profile', 'OpenAI ACP 商品流', 'OpenAPI 3.1 规范', 'llms.txt 索引']) {
    assert.ok(clientSrc.includes(label), `client.js 缺少 ${label}`)
    assert.ok(admHtml.includes(label), `admin-page.mjs 缺少 ${label}`)
  }
})
