/**
 * 出站网络与 IP 安全校验（零依赖）。
 *
 * 用于拦截 SSRF（服务端请求伪造）访问云元数据服务、回环与内网网段，
 * 以及判定反向代理 socket 是否可信。
 *
 * @module dsh-agent-business/lib/net-safety
 */

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
  '0.0.0.0',
  '::',
])

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function parseIpv4(ip) {
  const m = IPV4_RE.exec(ip)
  if (!m) return null
  const octets = m.slice(1).map((n) => Number(n))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return octets
}

function stripBrackets(host) {
  const s = String(host ?? '').trim().toLowerCase()
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s
}

/** 判定 IP 是否属于回环 / 私网 / 链路本地 / 保留网段。 */
export function isPrivateOrLoopbackIp(rawIp) {
  const ip = stripBrackets(rawIp)
  if (!ip) return false
  if (ip === '::1' || ip === '::' || ip === '0.0.0.0') return true
  if (ip.startsWith('::ffff:')) {
    return isPrivateOrLoopbackIp(ip.slice('::ffff:'.length))
  }
  const v4 = parseIpv4(ip)
  if (v4) {
    const [a, b] = v4
    if (a === 127) return true
    if (a === 10) return true
    if (a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  // IPv6 ULA (fc00::/7) 与链路本地 (fe80::/10)
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip)) return true
  return false
}

/** 判定主机名是否为云元数据地址（即使 allowPrivate=true 也必须拦截）。 */
export function isMetadataHost(rawHost) {
  const host = stripBrackets(rawHost)
  if (!host) return true
  if (METADATA_HOSTS.has(host)) return true
  if (host.startsWith('::ffff:')) return METADATA_HOSTS.has(host.slice('::ffff:'.length))
  return false
}

/**
 * 校验出站 HTTP/HTTPS URL 是否安全。
 * @param {string} rawUrl
 * @param {{ allowPrivate?: boolean }} [opts] allowPrivate=true 仅用于本机/内网支付桥接器，仍拦截云元数据
 * @returns {{ ok: true, url: string } | { ok: false, reason: string }}
 */
export function assertSafeOutboundUrl(rawUrl, { allowPrivate = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'URL 不能为空' }
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: 'URL 格式无效' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `不允许的协议：${parsed.protocol}` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL 不得包含内嵌账号密码' }
  }
  const host = stripBrackets(parsed.hostname)
  if (isMetadataHost(host)) {
    return { ok: false, reason: `禁止访问元数据或保留地址：${host}` }
  }
  if (!allowPrivate) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isPrivateOrLoopbackIp(host)
    ) {
      return { ok: false, reason: `禁止访问本机或内网地址：${host}` }
    }
  }
  return { ok: true, url: parsed.toString() }
}
