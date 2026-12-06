/**
 * QuickApp-side protocol helpers (ES5/ES6 compatible with Xiaomi Vela JS runtime).
 */

export const PROTOCOL_VERSION = 1

export function kindLabel(kind) {
  switch (kind) {
    case 'command':
      return '终端命令'
    case 'file-change':
      return '修改文件'
    case 'file-read':
      return '读取文件'
    case 'mcp-elicitation':
      return 'MCP 请求'
    case 'permission':
      return '权限请求'
    case 'user_input':
      return '等待输入'
    default:
      return '审批请求'
  }
}

export function riskLabel(item) {
  if (!item) return ''
  if (item.blocked) {
    return item.riskNote ? '锁定: ' + item.riskNote : '需手机确认'
  }
  if (item.risk === 'high') {
    return item.riskNote ? '高危: ' + item.riskNote : '高危操作'
  }
  if (item.risk === 'medium') {
    return item.riskNote ? '注意: ' + item.riskNote : '变更操作'
  }
  return '常规操作'
}

// The bridge supplies Unix timestamps in milliseconds.
export function formatRelativeTime(timestamp, now = Date.now()) {
  if (typeof timestamp !== 'number' || !isFinite(timestamp) || timestamp <= 0) return ''

  var minutes = Math.floor((now - timestamp) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return minutes + '分钟前'

  var hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + '小时前'
  return Math.floor(hours / 24) + '天前'
}

export function buildSyncPayload() {
  return JSON.stringify({
    v: PROTOCOL_VERSION,
    op: 'sync'
  })
}

export function buildDecidePayload(item, decision) {
  return JSON.stringify({
    v: PROTOCOL_VERSION,
    op: 'decide',
    id: item.id,
    tid: item.tid,
    d: decision
  })
}

export function safeParsePacket(raw) {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch (e) {
      return null
    }
  }
  return null
}
