import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { registerBackendApi } from '../lib/backend.js'
import { dshWebAuthPolicyFor } from '../lib/auth.js'
import { createA2aHandler } from '../lib/a2a-server.js'
import {
  createMcpHandler,
  SUPPORTED_MCP_VERSIONS,
  STOREFRONT_MCP_VERSION,
} from '../lib/storefront-protocol.js'
import { buildUcpProfile } from '../lib/discovery.js'
import { buildActProfile } from '../lib/act.js'
import { normalizeMerchant } from '../lib/schema.js'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, 'fixtures', 'merchant.dryrun.json')

function setup(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-align-'))
  const raw = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  if (typeof mutate === 'function') mutate(raw)
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
  const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
  return { dir, rt, raw, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('package.json：DSH 0.4 兼容范围、React 18/19 与零运行时依赖', () => {
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.0 <0.5.0')
  assert.equal(pkg.engines.node, '>=22.0.0')
  assert.ok(pkg.peerDependencies.react.includes('^18.2.0'))
  assert.ok(pkg.peerDependencies.react.includes('^19.0.0'))
  assert.ok(pkg.peerDependencies['react-dom'].includes('^19.0.0'))
  assert.deepEqual(pkg.dependencies, {})
})

test('DSH 0.4 webServer auth 策略：外部/公开路由 anonymous，管理面纵深防御 required', () => {
  const { rt, cleanup } = setup()
  try {
    const specs = new Map()
    const fakeCtx = {
      get: (name) => (name === 'webServer' ? { register: (def) => { specs.set(def.path, def); return () => {} } } : undefined),
    }
    registerBackendApi(fakeCtx, rt)

    const anonPaths = [
      '/shop',
      '/.well-known',
      '/feeds',
      '/openapi.json',
      '/llms.txt',
      '/webhook',
      '/healthz',
      '/mcp',
      '/utp',
      '/a2a',
    ]
    for (const p of anonPaths) {
      assert.equal(specs.get(p)?.auth, 'anonymous', `${p} 必须显式设为 auth: 'anonymous'`)
    }

    const apiSpec = specs.get('/dsh-agent-business-api')
    assert.equal(typeof apiSpec?.auth, 'function')

    // Fetch Headers & 普通对象都兼容
    const req = (path, method = 'GET', headers = {}) => ({
      url: new URL(`https://shop.example.com/dsh-agent-business-api${path}`),
      method,
      headers,
    })
    assert.equal(apiSpec.auth(req('/storefront')), 'anonymous')
    assert.equal(apiSpec.auth(req('/cards/catalog.json')), 'anonymous')
    assert.equal(apiSpec.auth(req('/cards/demo-ebook/order', 'POST')), 'anonymous')
    assert.equal(apiSpec.auth(req('/payments/alipay/return')), 'anonymous')
    assert.equal(apiSpec.auth(req('/download')), 'anonymous')
    assert.equal(apiSpec.auth(req('/overview', 'GET', new Headers({ authorization: 'Bearer tok123' }))), 'anonymous')
    assert.equal(apiSpec.auth(req('/overview')), 'required')
    assert.equal(apiSpec.auth(req('/orders')), 'required')
    assert.equal(apiSpec.auth(req('/settings')), 'required')

    assert.equal(dshWebAuthPolicyFor('/cards/quote', 'POST'), 'anonymous')
    assert.equal(dshWebAuthPolicyFor('/orders/ord_1/ship', 'POST'), 'required')
  } finally {
    cleanup()
  }
})

test('A2A v1.0 双模式：SendMessage/GetTask/ListTasks/CancelTask/GetExtendedAgentCard 与 v0.3 兼容', async () => {
  const { rt, cleanup } = setup()
  const origKey = process.env.DSH_MERCHANT_API_KEY
  delete process.env.DSH_MERCHANT_API_KEY
  try {
    const a2a = createA2aHandler(rt)

    // v1.0 SendMessage（TextPart 无 kind 字段）
    const sendText = await a2a({
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: { message: { role: 'ROLE_USER', parts: [{ text: '' }] } },
      }),
    })
    assert.equal(sendText.headers['a2a-version'], '1.0')
    assert.ok(sendText.body.result.task)
    const t1 = sendText.body.result.task
    assert.equal(t1.kind, undefined)
    assert.equal(t1.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(t1.status.message.role, 'ROLE_AGENT')
    assert.equal(t1.status.message.parts[0].kind, undefined)
    assert.equal(t1.status.message.parts[0].mediaType, 'text/plain')
    assert.equal(t1.artifacts[0].parts[1].mediaType, 'application/json')

    // v1.0 SendMessage（DataPart 无 kind 字段）
    const sendData = await a2a({
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'SendMessage',
        params: {
          message: {
            role: 'ROLE_USER',
            contextId: 'ctx-v1',
            parts: [{ data: { action: 'search_catalog', arguments: {} } }],
          },
        },
      }),
    })
    assert.equal(sendData.body.result.task.status.state, 'TASK_STATE_COMPLETED')

    // v1.0 GetTask + historyLength
    const got = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'GetTask', params: { id: t1.id, historyLength: 0 } }),
    })
    assert.equal(got.headers['a2a-version'], '1.0')
    assert.equal(got.body.result.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(got.body.result.history.length, 0)

    // v1.0 CancelTask（已完成任务返回 -32002）
    const cancelled = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'CancelTask', params: { id: t1.id } }),
    })
    assert.equal(cancelled.body.error.code, -32002)

    // v1.0 GetExtendedAgentCard
    const card = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'GetExtendedAgentCard' }),
    })
    assert.equal(card.headers['a2a-version'], '1.0')
    assert.equal(card.body.result.supportedInterfaces[0].protocolVersion, '1.0')

    // v1.0 ListTasks 未配置密钥 fail-closed
    const listNoKey = await a2a({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ListTasks', params: {} }),
    })
    assert.equal(listNoKey.status, 503)
    assert.ok(listNoKey.body.error)

    // v1.0 ListTasks 配置密钥后分页查询成功
    process.env.DSH_MERCHANT_API_KEY = 'a2a-secret'
    const listOk = await a2a({
      method: 'POST',
      headers: { authorization: 'Bearer a2a-secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ListTasks', params: { contextId: 'ctx-v1', pageSize: 1 } }),
    })
    assert.equal(listOk.status, 200)
    assert.equal(listOk.body.result.totalSize, 1)
    assert.equal(listOk.body.result.tasks.length, 1)
    assert.equal(listOk.body.result.tasks[0].contextId, 'ctx-v1')

    // v0.3 legacy message/send 仍返回旧结构
    const v03 = await a2a({
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'message/send',
        params: { message: { role: 'user', parts: [{ kind: 'text', text: '' }] } },
      }),
    })
    assert.equal(v03.headers['a2a-version'], '0.3')
    assert.equal(v03.body.result.kind, 'task')
    assert.equal(v03.body.result.status.state, 'completed')
  } finally {
    if (origKey === undefined) delete process.env.DSH_MERCHANT_API_KEY
    else process.env.DSH_MERCHANT_API_KEY = origKey
    cleanup()
  }
})

test('MCP 2025-11-25 与 2026-07-28：server/discover、版本协商、annotations、不支持版本报错', async () => {
  const { rt, cleanup } = setup()
  try {
    const mcp = createMcpHandler(rt)

    const disc = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
    })
    assert.equal(disc.status, 200)
    assert.equal(disc.headers['mcp-protocol-version'], '2026-07-28')
    assert.ok(disc.body.result.supportedVersions.includes('2026-07-28'))
    assert.ok(disc.body.result.supportedVersions.includes('2025-11-25'))
    assert.equal(disc.body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'dsh-agent-business-storefront')

    // initialize 默认 2025-11-25，显式 2025-06-18 则回显
    const initDef = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    })
    assert.equal(initDef.body.result.protocolVersion, STOREFRONT_MCP_VERSION)
    assert.equal(initDef.headers['mcp-protocol-version'], '2025-11-25')

    const initOld = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    assert.equal(initOld.body.result.protocolVersion, '2025-06-18')
    assert.equal(initOld.headers['mcp-protocol-version'], '2025-06-18')

    // 无状态 2026-07-28 调用附加 serverInfo _meta
    const call2026 = await mcp({
      method: 'POST',
      headers: { 'mcp-protocol-version': '2026-07-28' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'search_catalog',
          arguments: { query: '' },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    })
    assert.equal(call2026.headers['mcp-protocol-version'], '2026-07-28')
    assert.equal(call2026.body.result.isError, false)
    assert.ok(call2026.body.result._meta['io.modelcontextprotocol/serverInfo'])

    // 不支持的 MCP-Protocol-Version 返回 UnsupportedProtocolVersionError
    const badVer = await mcp({
      method: 'POST',
      headers: { 'mcp-protocol-version': '2099-01-01' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    })
    assert.equal(badVer.body.error.code, -32602)
    assert.deepEqual(badVer.body.error.data.supportedVersions, SUPPORTED_MCP_VERSIONS)

    // tools/list annotations
    const listed = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' }),
    })
    const byName = new Map(listed.body.result.tools.map((t) => [t.name, t]))
    assert.equal(byName.get('search_catalog').annotations.readOnlyHint, true)
    assert.equal(byName.get('create_order').annotations.readOnlyHint, false)
    assert.equal(byName.get('cancel_order').annotations.destructiveHint, true)
  } finally {
    cleanup()
  }
})

test('UCP 2026-08-25 payment_handlers 与 ACT 2.1 PSD/CID 诚实声明', () => {
  const { raw, cleanup } = setup()
  try {
    // dry_run-only 商家不应声明虚假真实支付处理器
    const dryUcp = buildUcpProfile(normalizeMerchant(raw))
    assert.deepEqual(dryUcp.ucp.payment_handlers, {})

    // 接入支付宝与微信支付后按反向域名声明
    raw.payments.rails.push(
      {
        rail_id: 'alipay',
        kind: 'alipay_aipay',
        status: 'connected',
        currencies: ['CNY'],
        config: {
          app_id: '2026001',
          private_key_ref: 'env://ALIPAY_PRIVATE_KEY',
          alipay_public_key_ref: 'env://ALIPAY_PUBLIC_KEY',
          notify_url: 'https://shop.example.com/webhook/payments',
        },
      },
      {
        rail_id: 'wechat',
        kind: 'wechat_aipay',
        status: 'connected',
        currencies: ['CNY'],
        config: {
          mchid: '1900000109',
          appid: 'wx_test_appid_demo',
          serial_no: 'SERIAL123',
          private_key_ref: 'env://WECHAT_PRIVATE_KEY',
          apiv3_key_ref: 'env://WECHAT_APIV3_KEY',
          notify_url: 'https://shop.example.com/webhook/payments',
        },
      },
    )
    raw.dsh = { ...(raw.dsh ?? {}), agent: { public_base_url: 'https://shop.example.com' } }
    const liveUcp = buildUcpProfile(normalizeMerchant(raw))
    assert.equal(liveUcp.ucp.payment_handlers['com.alipay.aipay'][0].id, 'alipay')
    assert.equal(liveUcp.ucp.payment_handlers['com.qq.weixin.pay'][0].id, 'wechat')

    const act = buildActProfile(normalizeMerchant(raw))
    assert.equal(act.spec_release_date, '2026-08-14')
    assert.equal(act.domains.PSD.a402_supported, false)
    assert.equal(act.domains.CID.discovery_endpoints.shop, 'https://shop.example.com/shop')
  } finally {
    cleanup()
  }
})
