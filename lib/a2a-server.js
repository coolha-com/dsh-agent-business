/**
 * A2A JSON-RPC 2.0 服务端（POST /a2a）。
 *
 * 双版本兼容：A2A v1.0（PascalCase 方法、supportedInterfaces、统一 Part 与 SCREAMING_SNAKE_CASE 枚举）
 * 与 A2A v0.3（message/send、tasks/get、tasks/cancel、agent/authenticatedExtendedCard）：
 *   - `SendMessage` / `message/send`：支持 TextPart（关键词检索在售商品）与 DataPart（`{ action, arguments }`，
 *     复用 `lib/storefront-protocol.js` 的白名单与鉴权，不暴露任何管理/资金出账动作）；
 *   - `GetTask` / `tasks/get`：查询内存保留的最近 200 条任务状态（支持 `historyLength`）；
 *   - `ListTasks`（v1.0 新增）：分页查询任务（fail-closed，须带 Bearer `DSH_MERCHANT_API_KEY`）；
 *   - `CancelTask` / `tasks/cancel`：取消未终态任务；
 *   - `GetExtendedAgentCard` / `agent/authenticatedExtendedCard` / `agent/getAuthenticatedExtendedCard`：返回完整 Agent Card。
 *
 * @module dsh-agent-business/lib/a2a-server
 */

import { randomUUID } from 'node:crypto'
import { A2A_PATH } from './constants.js'
import { buildAgentCard } from './a2a.js'
import { authorizeProgrammaticWrite, authConfigOf } from './auth.js'
import { STOREFRONT_ACTIONS, dispatchAction } from './storefront-protocol.js'

export { A2A_PATH }

const BY_TOOL = new Map(STOREFRONT_ACTIONS.map((a) => [a.tool, a]))
const BY_UTP = new Map(STOREFRONT_ACTIONS.map((a) => [`utp.${a.utp.replace('/', '.')}`, a]))
const MAX_TASKS = 200

const V1_METHODS = new Set(['SendMessage', 'GetTask', 'ListTasks', 'CancelTask', 'GetExtendedAgentCard'])
const ALL_METHODS = [
  'SendMessage',
  'GetTask',
  'ListTasks',
  'CancelTask',
  'GetExtendedAgentCard',
  'message/send',
  'tasks/get',
  'tasks/cancel',
  'agent/authenticatedExtendedCard',
  'agent/getAuthenticatedExtendedCard',
]

const STATE_TO_V1 = {
  submitted: 'TASK_STATE_SUBMITTED',
  working: 'TASK_STATE_WORKING',
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  canceled: 'TASK_STATE_CANCELED',
  rejected: 'TASK_STATE_REJECTED',
}
const STATE_FROM_V1 = Object.fromEntries(Object.entries(STATE_TO_V1).map(([k, v]) => [v, k]))

const normalizeState = (s) => {
  if (!s) return null
  const raw = String(s)
  if (STATE_FROM_V1[raw]) return STATE_FROM_V1[raw]
  const low = raw.toLowerCase()
  return STATE_TO_V1[low] ? low : null
}

const headerOf = (headers, name) => {
  if (!headers) return ''
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) return String(v ?? '')
  }
  return ''
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id: id ?? null, result })
const rpcError = (id, code, message, data) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
})

function saveTask(tasks, task) {
  tasks.set(task.id, task)
  while (tasks.size > MAX_TASKS) {
    const firstKey = tasks.keys().next().value
    if (firstKey === undefined) break
    tasks.delete(firstKey)
  }
}

function formatPart(part, v1) {
  if (!part || typeof part !== 'object') return part
  if (v1) {
    if (typeof part.text === 'string' && (part.kind === undefined || part.kind === 'text' || part.type === 'text')) {
      return { text: part.text, mediaType: part.mediaType ?? part.mimeType ?? 'text/plain' }
    }
    if (part.data && typeof part.data === 'object' && (part.kind === undefined || part.kind === 'data' || part.type === 'data')) {
      return { data: part.data, mediaType: part.mediaType ?? part.mimeType ?? 'application/json' }
    }
    const { kind: _k, type: _t, ...rest } = part
    return rest
  }
  if (typeof part.text === 'string' && (part.kind === undefined || part.kind === 'text' || part.type === 'text')) {
    return { kind: 'text', text: part.text }
  }
  if (part.data && typeof part.data === 'object' && (part.kind === undefined || part.kind === 'data' || part.type === 'data')) {
    return { kind: 'data', data: part.data }
  }
  return part
}

function formatMessage(msg, v1) {
  if (!msg || typeof msg !== 'object') return msg
  const rawRole = String(msg.role ?? 'user').toLowerCase()
  const isAgent = rawRole === 'agent' || rawRole === 'role_agent'
  const role = v1 ? (isAgent ? 'ROLE_AGENT' : 'ROLE_USER') : (isAgent ? 'agent' : 'user')
  const parts = Array.isArray(msg.parts) ? msg.parts.map((p) => formatPart(p, v1)) : []
  const { role: _r, parts: _p, ...rest } = msg
  return { ...rest, role, parts }
}

function formatTask(task, { v1 = false, historyLength } = {}) {
  const internalState = normalizeState(task.status?.state) ?? 'completed'
  const state = v1 ? (STATE_TO_V1[internalState] ?? internalState) : internalState
  let history = Array.isArray(task.history) ? task.history.map((m) => formatMessage(m, v1)) : []
  if (Number.isInteger(historyLength) && historyLength >= 0) {
    history = historyLength === 0 ? [] : history.slice(-historyLength)
  }
  const out = {
    id: task.id,
    contextId: task.contextId,
    status: {
      state,
      timestamp: task.status?.timestamp ?? new Date().toISOString(),
      ...(task.status?.message ? { message: formatMessage(task.status.message, v1) } : {}),
    },
    artifacts: (Array.isArray(task.artifacts) ? task.artifacts : []).map((art) => ({
      ...art,
      parts: Array.isArray(art.parts) ? art.parts.map((p) => formatPart(p, v1)) : [],
    })),
    history,
  }
  if (!v1) out.kind = 'task'
  return out
}

function makeTask({ id, contextId, state, userMessage, artifacts = [], statusMessage = null }) {
  return {
    id,
    contextId,
    status: {
      state: normalizeState(state) ?? 'completed',
      timestamp: new Date().toISOString(),
      ...(statusMessage ? { message: statusMessage } : {}),
    },
    artifacts,
    history: userMessage ? [userMessage] : [],
  }
}

/**
 * 构造 A2A JSON-RPC 2.0 处理器（双版本兼容 A2A v1.0 与 v0.3）。
 * 输入 `{ method, body, headers }` → `{ status, body, headers? }`。
 */
export function createA2aHandler(runtime) {
  const tasks = new Map()

  return async ({ method = 'POST', body = '', headers = {} } = {}) => {
    const reqVer = headerOf(headers, 'a2a-version').trim()
    const defaultVerHeader = { 'a2a-version': reqVer.startsWith('0.') ? '0.3' : '1.0' }
    const m = String(method ?? 'POST').toUpperCase()
    if (m === 'GET') {
      return {
        status: 200,
        headers: defaultVerHeader,
        body: {
          ok: true,
          endpoint: A2A_PATH,
          protocol: 'A2A JSON-RPC 2.0',
          protocol_versions: ['1.0', '0.3'],
          methods: ALL_METHODS,
          merchant_id: runtime?.merchant?.merchant?.id ?? null,
        },
      }
    }
    if (m !== 'POST') {
      return { status: 405, headers: { allow: 'GET, POST', ...defaultVerHeader }, body: { ok: false, code: 'METHOD_NOT_ALLOWED' } }
    }

    let rpc
    try {
      rpc = body ? JSON.parse(body) : null
    } catch {
      return { status: 200, headers: defaultVerHeader, body: rpcError(null, -32700, 'Parse error') }
    }
    if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      return { status: 200, headers: defaultVerHeader, body: rpcError(rpc?.id ?? null, -32600, 'Invalid Request') }
    }

    const isV1 = V1_METHODS.has(rpc.method) || reqVer.startsWith('1.')
    const verHeaders = { 'a2a-version': isV1 ? '1.0' : '0.3' }
    const params = rpc.params && typeof rpc.params === 'object' ? rpc.params : {}

    switch (rpc.method) {
      case 'GetExtendedAgentCard':
      case 'agent/authenticatedExtendedCard':
      case 'agent/getAuthenticatedExtendedCard': {
        if (!runtime?.merchant) {
          return { status: 200, headers: verHeaders, body: rpcError(rpc.id, -32000, '商家档案未就绪') }
        }
        return { status: 200, headers: verHeaders, body: rpcResult(rpc.id, buildAgentCard(runtime.merchant)) }
      }

      case 'GetTask':
      case 'tasks/get': {
        const taskId = params.id
        if (!taskId || !tasks.has(taskId)) {
          return { status: 200, headers: verHeaders, body: rpcError(rpc.id, -32001, `任务不存在：${String(taskId ?? '')}`) }
        }
        const historyLength = Number.isInteger(params.historyLength) && params.historyLength >= 0 ? params.historyLength : undefined
        return {
          status: 200,
          headers: verHeaders,
          body: rpcResult(rpc.id, formatTask(tasks.get(taskId), { v1: isV1, historyLength })),
        }
      }

      case 'ListTasks': {
        const auth = authorizeProgrammaticWrite(authConfigOf(runtime?.merchant), headers)
        if (!auth.ok) {
          return {
            status: auth.status,
            headers: verHeaders,
            body: rpcError(rpc.id, auth.status === 503 ? -32000 : -32003, auth.body?.message ?? 'Unauthorized', auth.body),
          }
        }
        const filterContextId = typeof params.contextId === 'string' && params.contextId ? params.contextId : null
        const filterStatus = params.status ? normalizeState(params.status) : null
        const rawPageSize = Number.parseInt(String(params.pageSize ?? 50), 10)
        const pageSize = Number.isFinite(rawPageSize) ? Math.max(1, Math.min(rawPageSize, 100)) : 50
        const rawOffset = Number.parseInt(String(params.pageToken ?? '0'), 10)
        const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0
        const historyLength = Number.isInteger(params.historyLength) && params.historyLength >= 0 ? params.historyLength : undefined

        const matched = [...tasks.values()]
          .reverse()
          .filter((t) => (!filterContextId || t.contextId === filterContextId) && (!filterStatus || t.status?.state === filterStatus))
        const totalSize = matched.length
        const page = matched.slice(offset, offset + pageSize).map((t) => formatTask(t, { v1: true, historyLength }))
        const nextPageToken = offset + pageSize < totalSize ? String(offset + pageSize) : ''
        return {
          status: 200,
          headers: verHeaders,
          body: rpcResult(rpc.id, { tasks: page, nextPageToken, pageSize, totalSize }),
        }
      }

      case 'CancelTask':
      case 'tasks/cancel': {
        const taskId = params.id
        if (!taskId || !tasks.has(taskId)) {
          return { status: 200, headers: verHeaders, body: rpcError(rpc.id, -32001, `任务不存在：${String(taskId ?? '')}`) }
        }
        const t = tasks.get(taskId)
        if (['completed', 'failed', 'canceled', 'rejected'].includes(t.status?.state)) {
          return { status: 200, headers: verHeaders, body: rpcError(rpc.id, -32002, '任务已进入终态，无法取消') }
        }
        t.status = { state: 'canceled', timestamp: new Date().toISOString() }
        saveTask(tasks, t)
        return {
          status: 200,
          headers: verHeaders,
          body: rpcResult(rpc.id, formatTask(t, { v1: isV1 })),
        }
      }

      case 'SendMessage':
      case 'message/send': {
        if (!runtime?.ledger || !runtime?.merchant) {
          return { status: 200, headers: verHeaders, body: rpcError(rpc.id, -32000, '商家档案未就绪，暂不接受 A2A 任务') }
        }
        const msg = params.message && typeof params.message === 'object' ? params.message : {}
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const taskId = `task_${randomUUID().slice(0, 12)}`
        const contextId = typeof msg.contextId === 'string' && msg.contextId ? msg.contextId : `ctx_${randomUUID().slice(0, 12)}`

        const dataPart = parts.find(
          (p) => p && typeof p === 'object' && p.data && typeof p.data === 'object' && (p.kind === undefined || p.kind === 'data' || p.type === 'data'),
        )
        if (dataPart) {
          const actionName = String(dataPart.data.action ?? '')
          const action = BY_TOOL.get(actionName) ?? BY_UTP.get(actionName)
          if (!action) {
            const task = makeTask({
              id: taskId,
              contextId,
              state: 'failed',
              userMessage: msg,
              statusMessage: { role: 'agent', parts: [{ text: `不支持或未开放的动作：${actionName}` }] },
            })
            saveTask(tasks, task)
            const formatted = formatTask(task, { v1: isV1 })
            return { status: 200, headers: verHeaders, body: rpcResult(rpc.id, isV1 ? { task: formatted } : formatted) }
          }
          const out = dispatchAction(runtime, action, dataPart.data.arguments ?? {}, headers)
          const ok = out.body?.ok !== false
          const task = makeTask({
            id: taskId,
            contextId,
            state: ok ? 'completed' : 'failed',
            userMessage: msg,
            artifacts: [
              {
                artifactId: `art_${randomUUID().slice(0, 8)}`,
                name: action.tool,
                parts: [{ data: out.body }],
              },
            ],
            statusMessage: {
              role: 'agent',
              parts: [{ text: ok ? `已执行 ${action.tool}` : (out.body?.message ?? '执行失败') }],
            },
          })
          saveTask(tasks, task)
          const formatted = formatTask(task, { v1: isV1 })
          return { status: 200, headers: verHeaders, body: rpcResult(rpc.id, isV1 ? { task: formatted } : formatted) }
        }

        const textPart = parts.find(
          (p) => p && typeof p === 'object' && typeof p.text === 'string' && (p.kind === undefined || p.kind === 'text' || p.type === 'text'),
        )
        const query = textPart ? textPart.text.trim() : ''
        const searchRes = runtime.ledger.searchCatalog({ query })
        const items = searchRes.items ?? searchRes.results ?? []
        const summary =
          items.length > 0
            ? `为您找到 ${items.length} 个商品：` +
              items.slice(0, 5).map((i) => `${i.name}（${i.price?.amount ?? '—'} ${i.price?.currency ?? ''}）`).join('、')
            : `暂未找到匹配「${query}」的商品，可传空关键词查看全部目录。`
        const task = makeTask({
          id: taskId,
          contextId,
          state: 'completed',
          userMessage: msg,
          artifacts: [
            {
              artifactId: `art_${randomUUID().slice(0, 8)}`,
              name: 'catalog',
              parts: [
                { text: summary },
                { data: { ok: true, query, items } },
              ],
            },
          ],
          statusMessage: { role: 'agent', parts: [{ text: summary }] },
        })
        saveTask(tasks, task)
        const formatted = formatTask(task, { v1: isV1 })
        return { status: 200, headers: verHeaders, body: rpcResult(rpc.id, isV1 ? { task: formatted } : formatted) }
      }

      default:
        return { status: 200, headers: verHeaders, body: rpcError(rpc.id, -32601, `Method not found: ${rpc.method}`) }
    }
  }
}
