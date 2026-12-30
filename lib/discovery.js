/**
 * 跨协议机器发现与商品流投影（零依赖）：
 *   1. Google UCP Profile（/.well-known/ucp，dev.ucp.shopping）
 *   2. OpenAI ACP Product Feed（/feeds/acp.jsonl 与 /feeds/acp.json）
 *   3. OpenAPI 3.1 公开发现规范（/openapi.json，绝不包含管理面接口）
 *   4. /llms.txt 站点级 Markdown 机器索引
 *   5. /robots.txt AI 爬虫访问策略（独立部署用）
 *
 * 诚实表述：UCP Profile 与 ACP Product Feed 为商家侧结构投影，
 * 仅声明搜索/发现能力（is_eligible_checkout=false / enable_checkout=false），
 * 不宣称已通过官方一致性认证或实现 OpenAI Instant Checkout。
 *
 * @module dsh-agent-business/lib/discovery
 */

import {
  REST_API_PATH,
  SHOP_PATH,
  MCP_PATH,
  UTP_REST_PREFIX,
  A2A_PATH,
  ACT_PROFILE_PATH,
  UCP_PROFILE_PATH,
  ACP_FEED_JSONL_PATH,
  ACP_FEED_JSON_PATH,
  OPENAPI_PATH,
  LLMS_TXT_PATH,
  isValidImageUrl,
} from './constants.js'
import { AGENT_DESCRIPTION_PATH, ACS_PATH } from './gbz185.js'
import { toCents } from './money.js'

export const UCP_SPEC_VERSION = '2026-08-25'
export const UCP_LEGACY_VERSION = '2026-01-11'
export const ACP_SPEC_VERSION = '2026-04-17'
export { UCP_PROFILE_PATH, ACP_FEED_JSONL_PATH, ACP_FEED_JSON_PATH, OPENAPI_PATH, LLMS_TXT_PATH }

function baseUrlOf(merchant) {
  const agent = merchant?.dsh?.agent ?? {}
  return String(agent.service_endpoint || agent.public_base_url || '').replace(/\/+$/, '')
}

const mkUrl = (base, path) => (base ? `${base}${path}` : path)

/** 构造 UCP 2026-08-25 payment_handlers（仅声明已连接的真实非 dry_run 支付轨道）。 */
function buildUcpPaymentHandlers(merchant) {
  const rails = Array.isArray(merchant?.payments?.rails) ? merchant.payments.rails : []
  const handlers = {}
  for (const r of rails) {
    if (!r || r.status !== 'connected') continue
    if (r.kind === 'alipay_aipay') {
      handlers['com.alipay.aipay'] = handlers['com.alipay.aipay'] ?? []
      handlers['com.alipay.aipay'].push({
        id: r.rail_id ?? 'alipay',
        version: UCP_SPEC_VERSION,
        spec: 'https://aipay.alipay.com/',
        available_instruments: [{ type: 'alipay_aipay' }],
      })
    } else if (r.kind === 'wechat_aipay') {
      handlers['com.qq.weixin.pay'] = handlers['com.qq.weixin.pay'] ?? []
      handlers['com.qq.weixin.pay'].push({
        id: r.rail_id ?? 'wechat',
        version: UCP_SPEC_VERSION,
        spec: 'https://pay.weixin.qq.com/',
        available_instruments: [{ type: 'wechat_pay' }],
      })
    }
  }
  return handlers
}

/**
 * 构造 Google UCP（Universal Commerce Protocol）发现档案（发布到 /.well-known/ucp）。
 * 默认输出 2026-08-25 规范结构；传 `ucpVersion: '2026-01-11'` 可兼容旧版目录或客户端。
 */
export function buildUcpProfile(merchant, { pluginVersion = '0.4.0', ucpVersion = UCP_SPEC_VERSION } = {}) {
  const m = merchant?.merchant ?? {}
  const base = baseUrlOf(merchant)
  const mcpEnabled = merchant?.dsh?.mcp?.enabled === true
  const hasCoupons =
    Array.isArray(merchant?.promotions?.coupons) && merchant.promotions.coupons.some((c) => c?.active !== false)
  const protocolCompat = [
    'ucp',
    'acp_feed',
    'a2a',
    'utp',
    'act',
    'gbz185_description_mapping',
    ...(mcpEnabled ? ['mcp'] : []),
  ]
  const merchantInfo = {
    id: m.id ?? null,
    name: m.name ?? null,
    currency: m.currency ?? null,
    storefront_url: mkUrl(base, SHOP_PATH),
    support: m.support?.human_channel ?? null,
  }

  if (ucpVersion === UCP_LEGACY_VERSION) {
    const legacyCaps = [
      {
        name: 'dev.ucp.shopping.catalog',
        alias: 'catalog.search',
        version: UCP_LEGACY_VERSION,
        description: 'Search and inspect active merchant products, pricing, and stock availability.',
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/source/search`),
        feed_endpoint: mkUrl(base, ACP_FEED_JSONL_PATH),
        ...(mcpEnabled ? { mcp_tool: 'search_catalog' } : {}),
      },
      {
        name: 'dev.ucp.shopping.checkout',
        version: UCP_LEGACY_VERSION,
        description: 'Create merchant-controlled orders and checkout sessions.',
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/purchase/create`),
        storefront_url: mkUrl(base, SHOP_PATH),
        ...(mcpEnabled ? { mcp_tool: 'create_order' } : {}),
      },
      {
        name: 'dev.ucp.shopping.fulfillment',
        extends: 'dev.ucp.shopping.checkout',
        version: UCP_LEGACY_VERSION,
        description: 'Query delivery, shipment tracking, and digital fulfillment status.',
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/fulfill/status`),
      },
    ]
    if (hasCoupons) {
      legacyCaps.push({
        name: 'dev.ucp.shopping.discount',
        extends: 'dev.ucp.shopping.checkout',
        version: UCP_LEGACY_VERSION,
        description: 'Calculate quotes with coupon codes and regional shipping rules.',
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/negotiate/quote`),
      })
    }
    return {
      ucp: {
        version: UCP_LEGACY_VERSION,
        services: {
          'dev.ucp.shopping': {
            version: UCP_LEGACY_VERSION,
            spec: 'https://ucp.dev/specification/overview',
            rest: {
              schema: mkUrl(base, OPENAPI_PATH),
              endpoint: mkUrl(base, UTP_REST_PREFIX),
            },
            a2a: {
              endpoint: mkUrl(base, A2A_PATH),
              agent_card: mkUrl(base, '/.well-known/agent-card.json'),
            },
            ...(mcpEnabled
              ? {
                  mcp: {
                    endpoint: mkUrl(base, MCP_PATH),
                    protocol_version: '2025-06-18',
                    transport: 'streamable-http-jsonrpc',
                  },
                }
              : {}),
          },
        },
        capabilities: legacyCaps,
      },
      merchant: merchantInfo,
      conformance_status: 'self_declared_projection',
      disclaimer: '本声明按 Google UCP (ucp.dev) 2026-01-11 兼容结构投影生成，不构成官方认证。',
      plugin_version: pluginVersion,
      supported_versions: [UCP_SPEC_VERSION, UCP_LEGACY_VERSION],
      protocol_compat: protocolCompat,
    }
  }

  const services = [
    {
      version: UCP_SPEC_VERSION,
      spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/overview/`,
      transport: 'rest',
      endpoint: mkUrl(base, UTP_REST_PREFIX),
      schema: mkUrl(base, OPENAPI_PATH),
    },
    {
      version: UCP_SPEC_VERSION,
      spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/overview/`,
      transport: 'a2a',
      endpoint: mkUrl(base, '/.well-known/agent-card.json'),
    },
    ...(mcpEnabled
      ? [
          {
            version: UCP_SPEC_VERSION,
            spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/overview/`,
            transport: 'mcp',
            endpoint: mkUrl(base, MCP_PATH),
            protocol_version: '2025-11-25',
            supported_versions: ['2026-07-28', '2025-11-25', '2025-06-18'],
          },
        ]
      : []),
  ]

  const capabilities = {
    'dev.ucp.shopping.catalog': [
      {
        version: UCP_SPEC_VERSION,
        spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/overview/`,
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/source/search`),
        feed_endpoint: mkUrl(base, ACP_FEED_JSONL_PATH),
        ...(mcpEnabled ? { mcp_tool: 'search_catalog' } : {}),
      },
    ],
    'dev.ucp.shopping.checkout': [
      {
        version: UCP_SPEC_VERSION,
        spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/shopping/checkout`,
        schema: `https://ucp.dev/${UCP_SPEC_VERSION}/schemas/shopping/checkout.json`,
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/purchase/create`),
        storefront_url: mkUrl(base, SHOP_PATH),
        ...(mcpEnabled ? { mcp_tool: 'create_order' } : {}),
      },
    ],
    'dev.ucp.shopping.fulfillment': [
      {
        version: UCP_SPEC_VERSION,
        spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/shopping/extensions/fulfillment`,
        schema: `https://ucp.dev/${UCP_SPEC_VERSION}/schemas/shopping/fulfillment.json`,
        extends: 'dev.ucp.shopping.checkout',
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/fulfill/status`),
      },
    ],
  }

  if (hasCoupons) {
    capabilities['dev.ucp.shopping.discount'] = [
      {
        version: UCP_SPEC_VERSION,
        spec: `https://ucp.dev/${UCP_SPEC_VERSION}/specification/shopping/extensions/discount`,
        schema: `https://ucp.dev/${UCP_SPEC_VERSION}/schemas/shopping/discount.json`,
        extends: 'dev.ucp.shopping.checkout',
        rest_endpoint: mkUrl(base, `${UTP_REST_PREFIX}/negotiate/quote`),
      },
    ]
  }

  return {
    ucp: {
      version: UCP_SPEC_VERSION,
      services: {
        'dev.ucp.shopping': services,
      },
      capabilities,
      payment_handlers: buildUcpPaymentHandlers(merchant),
    },
    merchant: merchantInfo,
    conformance_status: 'self_declared_projection',
    disclaimer: `本声明按 Google UCP (ucp.dev) ${UCP_SPEC_VERSION} 结构投影生成，不构成官方认证。`,
    plugin_version: pluginVersion,
    supported_versions: [UCP_SPEC_VERSION, UCP_LEGACY_VERSION],
    protocol_compat: protocolCompat,
  }
}

/**
 * 构造 OpenAI ACP Product Feed 条目数组（只包含在售商品）。
 * 诚实声明：仅开启搜索发现，不宣称支持 OpenAI Instant Checkout。
 */
export function buildAcpFeedItems(merchant, { ledger = null, query = null, limit = 500 } = {}) {
  const m = merchant?.merchant ?? {}
  const base = baseUrlOf(merchant)
  const stockDisplay = merchant?.dsh?.privacy?.stock_display ?? 'exact'
  const q = typeof query === 'string' && query.trim() ? query.trim().toLowerCase() : null
  const cap = Math.max(1, Math.min(Number(limit) || 500, 1000))
  const catalog = Array.isArray(merchant?.catalog) ? merchant.catalog : []

  const items = catalog
    .filter((i) => i && i.status !== 'inactive')
    .filter((i) => {
      if (!q) return true
      return [i.name, i.description, i.item_id, i.type]
        .filter((v) => typeof v === 'string')
        .some((v) => v.toLowerCase().includes(q))
    })
    .slice(0, cap)

  return items.map((item) => {
    const rawStock =
      ledger && typeof ledger.availableStock === 'function'
        ? ledger.availableStock(item)
        : item.availability?.source === 'fixed'
          ? (item.availability.stock ?? null)
          : null
    const availability = typeof rawStock === 'number' && rawStock <= 0 ? 'out_of_stock' : 'in_stock'
    const exactStock = stockDisplay === 'exact' && typeof rawStock === 'number' ? rawStock : null
    const currency = item.price?.currency ?? m.currency ?? 'CNY'
    const amount = item.price?.amount ?? '0.00'
    const encodedId = encodeURIComponent(item.item_id ?? '')
    const resolvedImage = isValidImageUrl(item.image_url)
      ? /^https?:\/\//i.test(item.image_url)
        ? item.image_url
        : mkUrl(base, item.image_url)
      : null

    const itemUrl = mkUrl(base, `${SHOP_PATH}/${encodedId}`)
    const entry = {
      id: item.item_id,
      item_id: item.item_id,
      title: item.name,
      description: item.description ?? '',
      link: itemUrl,
      url: itemUrl,
      price: `${amount} ${currency}`,
      price_amount: String(amount),
      price_minor_units: { amount: toCents(amount) ?? 0, currency },
      currency,
      availability,
      is_digital: item.type !== 'physical',
      product_type: item.type ?? null,
      fulfillment_type: item.fulfillment ?? null,
      brand: m.name ?? null,
      seller_name: m.name ?? null,
      card_url: mkUrl(base, `${REST_API_PATH}/cards/${encodedId}`),
      is_eligible_search: true,
      is_eligible_checkout: false,
      enable_search: true,
      enable_checkout: false,
    }
    if (exactStock !== null) entry.inventory_quantity = exactStock
    if (base) entry.seller_url = mkUrl(base, SHOP_PATH)
    if (resolvedImage) {
      entry.image_link = resolvedImage
      entry.image_url = resolvedImage
    }
    return entry
  })
}

/** 渲染 OpenAI ACP Product Feed（NDJSON / JSONL）。 */
export function renderAcpFeedJsonl(merchant, opts = {}) {
  const items = buildAcpFeedItems(merchant, opts)
  if (items.length === 0) return ''
  return `${items.map((x) => JSON.stringify(x)).join('\n')}\n`
}

/** 构造 OpenAI ACP Product Feed（JSON 包装）。 */
export function buildAcpFeedJson(merchant, opts = {}) {
  const m = merchant?.merchant ?? {}
  const base = baseUrlOf(merchant)
  const items = buildAcpFeedItems(merchant, opts)
  return {
    ok: true,
    spec: 'openai-acp-product-feed',
    spec_version: ACP_SPEC_VERSION,
    is_eligible_search: true,
    is_eligible_checkout: false,
    enable_search: true,
    enable_checkout: false,
    merchant: {
      id: m.id ?? null,
      name: m.name ?? null,
      storefront_url: mkUrl(base, SHOP_PATH),
    },
    count: items.length,
    items,
  }
}

/**
 * 构造 OpenAPI 3.1 公开只读与受控交易接口规范（/openapi.json）。
 * 严格排除管理面接口（/overview、/settings、/setup、/audit、/export/*、/refunds/*）。
 */
export function buildOpenApiSpec(merchant, { pluginVersion = '0.4.0' } = {}) {
  const m = merchant?.merchant ?? {}
  const base = baseUrlOf(merchant)
  const servers = base ? [{ url: base, description: `${m.name ?? 'Merchant'} Public Endpoint` }] : [{ url: '/', description: 'Merchant Public Endpoint' }]
  const okJson = (desc) => ({
    200: { description: desc, content: { 'application/json': { schema: { type: 'object' } } } },
  })
  return {
    openapi: '3.1.0',
    info: {
      title: `${m.name ?? 'DSH Merchant'} — Public Agent Commerce API`,
      version: pluginVersion,
      description:
        'Public discovery, product card, ACP feed, and UTP REST endpoints exposed by this self-hosted merchant agent. Admin endpoints are intentionally excluded.',
      ...(m.support?.human_channel ? { contact: { name: m.name ?? 'Merchant Support', url: base ? mkUrl(base, SHOP_PATH) : undefined } } : {}),
    },
    servers,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Programmatic write API key (DSH_MERCHANT_API_KEY).',
        },
      },
    },
    paths: {
      [`${REST_API_PATH}/cards/catalog.json`]: {
        get: {
          operationId: 'listProductCards',
          summary: 'List active product cards (dsh-product-card/1.0)',
          responses: okJson('Product card catalog'),
        },
      },
      [`${REST_API_PATH}/cards/{item_id}`]: {
        get: {
          operationId: 'getProductCard',
          summary: 'Get a single product card JSON',
          parameters: [{ name: 'item_id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okJson('Product card JSON'),
        },
      },
      [`${REST_API_PATH}/cards/quote`]: {
        post: {
          operationId: 'calculatePublicQuote',
          summary: 'Calculate a read-only quote with optional coupon and shipping region',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    item_id: { type: 'string' },
                    quantity: { type: 'integer', minimum: 1 },
                    variant_id: { type: 'string' },
                    items: { type: 'array', items: { type: 'object' } },
                    coupon_code: { type: 'string' },
                    shipping_region: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: okJson('Calculated quote'),
        },
      },
      [UTP_REST_PREFIX]: {
        get: {
          operationId: 'getUtpIndex',
          summary: 'List exposed UTP REST primitive actions',
          responses: okJson('UTP REST index'),
        },
      },
      [`${UTP_REST_PREFIX}/source/search`]: {
        get: {
          operationId: 'utpSearchCatalog',
          summary: 'Search active catalog via UTP REST projection',
          parameters: [{ name: 'query', in: 'query', schema: { type: 'string' } }],
          responses: okJson('Catalog search results'),
        },
      },
      [`${UTP_REST_PREFIX}/source/lookup`]: {
        get: {
          operationId: 'utpGetProduct',
          summary: 'Look up a single product via UTP REST projection',
          parameters: [{ name: 'item_id', in: 'query', required: true, schema: { type: 'string' } }],
          responses: okJson('Product details'),
        },
      },
      [`${UTP_REST_PREFIX}/source/inventory`]: {
        get: {
          operationId: 'utpCheckInventory',
          summary: 'Check product inventory via UTP REST projection',
          parameters: [{ name: 'item_id', in: 'query', required: true, schema: { type: 'string' } }],
          responses: okJson('Inventory status'),
        },
      },
      [`${UTP_REST_PREFIX}/negotiate/quote`]: {
        post: {
          operationId: 'utpCalculateQuote',
          summary: 'Calculate a quote via UTP REST projection',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          responses: okJson('Quote response'),
        },
      },
      [`${UTP_REST_PREFIX}/purchase/create`]: {
        post: {
          operationId: 'utpCreateOrder',
          summary: 'Create an order via UTP REST projection (requires Bearer DSH_MERCHANT_API_KEY)',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          responses: okJson('Created order'),
        },
      },
      [ACP_FEED_JSONL_PATH]: {
        get: {
          operationId: 'getAcpProductFeedJsonl',
          summary: `OpenAI ACP Product Feed (${ACP_SPEC_VERSION}) stream (JSON Lines / NDJSON)`,
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
          ],
          responses: {
            200: { description: 'NDJSON product feed', content: { 'application/x-ndjson': { schema: { type: 'string' } } } },
          },
        },
      },
      [ACP_FEED_JSON_PATH]: {
        get: {
          operationId: 'getAcpProductFeedJson',
          summary: `OpenAI ACP Product Feed (${ACP_SPEC_VERSION}, JSON)`,
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
          ],
          responses: okJson('JSON product feed'),
        },
      },
      [UCP_PROFILE_PATH]: {
        get: {
          operationId: 'getUcpProfile',
          summary: `Google UCP (${UCP_SPEC_VERSION}) discovery profile (supports ?version=2026-01-11)`,
          parameters: [{ name: 'version', in: 'query', schema: { type: 'string', enum: [UCP_SPEC_VERSION, UCP_LEGACY_VERSION] } }],
          responses: okJson('UCP profile JSON'),
        },
      },
      ['/.well-known/agent-card.json']: {
        get: {
          operationId: 'getAgentCard',
          summary: 'A2A v1.0 Agent Card (with supportedInterfaces & v0.3 legacy fields)',
          responses: okJson('Agent Card JSON'),
        },
      },
      ['/.well-known/utp']: {
        get: {
          operationId: 'getUtpProfile',
          summary: 'UTP Profile',
          responses: okJson('UTP Profile JSON'),
        },
      },
      [ACT_PROFILE_PATH]: {
        get: {
          operationId: 'getActProfile',
          summary: 'ACT 2.1 four-domain trust metadata projection (self-declared)',
          responses: okJson('ACT 2.1 profile JSON'),
        },
      },
      [AGENT_DESCRIPTION_PATH]: {
        get: {
          operationId: 'getAgentDescription',
          summary: 'GB/Z 185.4 agent description projection',
          responses: okJson('Agent description JSON'),
        },
      },
      [ACS_PATH]: {
        get: {
          operationId: 'getAcsProfile',
          summary: 'AIP/ACPs ACS capability projection',
          responses: okJson('ACS JSON'),
        },
      },
      [LLMS_TXT_PATH]: {
        get: {
          operationId: 'getLlmsIndex',
          summary: 'Site-level llms.txt discovery index',
          responses: {
            200: { description: 'Markdown index', content: { 'text/plain': { schema: { type: 'string' } } } },
          },
        },
      },
      ['/healthz']: {
        get: {
          operationId: 'healthCheck',
          summary: 'Health check probe',
          responses: okJson('Service health'),
        },
      },
    },
  }
}

/** 构造站点级 /llms.txt Markdown 机器发现索引。 */
export function buildLlmsTxt(merchant) {
  const m = merchant?.merchant ?? {}
  const base = baseUrlOf(merchant)
  const mcpEnabled = merchant?.dsh?.mcp?.enabled === true
  const activeItems = (Array.isArray(merchant?.catalog) ? merchant.catalog : []).filter((i) => i && i.status !== 'inactive')
  const lines = [
    `# ${m.name ?? 'DSH Merchant Agent'}`,
    '',
    `> ${m.intro ?? `${m.name ?? 'Merchant'} self-hosted AI commerce storefront. No payment escrow by directories.`}`,
    '',
    '## Storefront',
    `- [Storefront](${mkUrl(base, SHOP_PATH)}): Browse and purchase active products directly.`,
    ...activeItems.map((i) => {
      const price = i.price ? `${i.price.amount ?? ''} ${i.price.currency ?? m.currency ?? ''}`.trim() : ''
      const desc = i.description ? ` — ${i.description}` : ''
      return `- [${i.name ?? i.item_id}](${mkUrl(base, `${SHOP_PATH}/${encodeURIComponent(i.item_id)}`)}) (${price})${desc}`
    }),
    '',
    '## Machine Discovery Endpoints',
    `- [Google UCP Profile](${mkUrl(base, UCP_PROFILE_PATH)}): Universal Commerce Protocol (${UCP_SPEC_VERSION}, supports ?version=${UCP_LEGACY_VERSION}) discovery profile.`,
    `- [A2A Agent Card](${mkUrl(base, '/.well-known/agent-card.json')}): A2A v1.0 Agent Card (supportedInterfaces + v0.3 compatibility).`,
    `- [A2A JSON-RPC 2.0](${mkUrl(base, A2A_PATH)}): Agent-to-Agent v1.0 (SendMessage/GetTask/ListTasks/CancelTask/GetExtendedAgentCard) & v0.3 aliases.`,
    `- [UTP Profile](${mkUrl(base, '/.well-known/utp')}): Universal Transaction Protocol profile.`,
    `- [UTP REST Projection](${mkUrl(base, UTP_REST_PREFIX)}): Six-primitive REST API index.`,
    `- [OpenAI ACP Product Feed (JSONL)](${mkUrl(base, ACP_FEED_JSONL_PATH)}): Product Feed Spec (${ACP_SPEC_VERSION}) stream (is_eligible_search=true, is_eligible_checkout=false).`,
    `- [OpenAI ACP Product Feed (JSON)](${mkUrl(base, ACP_FEED_JSON_PATH)}): Product Feed Spec (${ACP_SPEC_VERSION}) JSON list.`,
    `- [OpenAPI 3.1 Spec](${mkUrl(base, OPENAPI_PATH)}): Public read-only & controlled commerce API specification.`,
    `- [Product Cards Catalog](${mkUrl(base, `${REST_API_PATH}/cards/catalog.json`)}): dsh-product-card/1.0 catalog with order tokens.`,
    `- [GB/Z 185 Description](${mkUrl(base, AGENT_DESCRIPTION_PATH)}): Agent description projection (self-declared, non-certified).`,
    `- [AIP/ACPs ACS](${mkUrl(base, ACS_PATH)}): ACS capability projection.`,
    `- [ACT 2.1 Profile](${mkUrl(base, ACT_PROFILE_PATH)}): Four-domain trust metadata projection (self-declared, non-certified).`,
  ]
  if (mcpEnabled) {
    lines.push(`- [MCP Endpoint (JSON-RPC 2.0)](${mkUrl(base, MCP_PATH)}): Model Context Protocol storefront server (2025-11-25 & 2026-07-28, compatible with 2025-06-18).`)
  }
  return `${lines.join('\n')}\n`
}

/** 构造面向 AI 爬虫与搜索引擎的 /robots.txt（放行公开店头与发现面，屏蔽管理面）。 */
export function buildRobotsTxt(merchant) {
  const base = baseUrlOf(merchant)
  const agents = [
    'OAI-SearchBot',
    'GPTBot',
    'ChatGPT-User',
    'Google-Extended',
    'Googlebot',
    'ClaudeBot',
    'Claude-SearchBot',
    'PerplexityBot',
    'Perplexity-User',
    'Applebot-Extended',
    'xAI-Bot',
    'Bingbot',
    '*',
  ]
  const allows = [
    `Allow: ${SHOP_PATH}`,
    `Allow: ${LLMS_TXT_PATH}`,
    'Allow: /.well-known/',
    `Allow: ${OPENAPI_PATH}`,
    'Allow: /feeds/',
    `Allow: ${REST_API_PATH}/cards/`,
    `Allow: ${REST_API_PATH}/storefront`,
  ]
  const disallows = [
    'Disallow: /admin',
    `Disallow: ${REST_API_PATH}/overview`,
    `Disallow: ${REST_API_PATH}/orders`,
    `Disallow: ${REST_API_PATH}/refunds`,
    `Disallow: ${REST_API_PATH}/settings`,
    `Disallow: ${REST_API_PATH}/setup`,
    `Disallow: ${REST_API_PATH}/audit`,
    `Disallow: ${REST_API_PATH}/export`,
  ]
  const lines = [
    ...agents.map((a) => `User-Agent: ${a}`),
    ...allows,
    ...disallows,
  ]
  if (base) {
    lines.push('', `# Machine discovery index: ${base}${LLMS_TXT_PATH}`)
  }
  return `${lines.join('\n')}\n`
}
