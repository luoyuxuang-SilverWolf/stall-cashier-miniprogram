const DEFAULT_MIN_VERSION = '0.9.5'
const CONFIG_DOCUMENT_ID = 'client_version'

function parse(value) {
  const matched = String(value || '').trim().match(/^[vV]?(\d+)\.(\d+)\.(\d+)$/)
  if (!matched) return null
  return matched.slice(1).map((part) => Number(part))
}

function compare(left, right) {
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index++) {
    if (a[index] > b[index]) return 1
    if (a[index] < b[index]) return -1
  }
  return 0
}

async function minimumVersion(db) {
  try {
    const result = await db.collection('app_config').doc(CONFIG_DOCUMENT_ID).get()
    const configured = result && result.data && result.data.minClientVersion
    return parse(configured) ? String(configured).trim() : DEFAULT_MIN_VERSION
  } catch (error) {
    return DEFAULT_MIN_VERSION
  }
}

async function assertClientVersion(db, event) {
  const minimum = await minimumVersion(db)
  const raw = event && event.clientVersion
  const current = parse(raw) ? String(raw).trim().replace(/^[vV]/, '') : ''
  const comparison = current ? compare(current, minimum) : null
  if (comparison !== null && comparison >= 0) {
    return { currentVersion: current, minClientVersion: minimum }
  }
  const shownCurrent = raw === undefined || raw === null || raw === '' ? '0.9.0' : current || '无法识别'
  const error = new Error(
    '当前版本过低，请联系开发人员\n当前版本：' +
      shownCurrent +
      '\n最低版本：' +
      minimum +
      '\n请联系开发人员获取最新测试版本'
  )
  error.code = 'CLIENT_VERSION_TOO_LOW'
  error.detail = { currentVersion: shownCurrent, minClientVersion: minimum }
  throw error
}

module.exports = {
  DEFAULT_MIN_VERSION,
  CONFIG_DOCUMENT_ID,
  parse,
  compare,
  assertClientVersion
}
