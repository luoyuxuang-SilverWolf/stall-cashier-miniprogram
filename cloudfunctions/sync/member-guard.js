// Every business request checks legacy member names directly. The persisted
// nameBlocked flag is only a UI hint and may be stale before shop.info runs.
const NAME_PATTERN = /^[A-Za-z0-9\u3400-\u4DBF\u4E00-\u9FFF]{1,12}$/

function memberId(member) {
  return String((member && (member._id || member.openid)) || '')
}

function normalized(member) {
  const name = String((member && member.nick) || '').trim()
  return NAME_PATTERN.test(name) ? name.toLowerCase() : ''
}

function issue(mine, members) {
  if (!mine) return ''
  const name = normalized(mine)
  if (!name) return '称呼只能包含中文、英文字母和数字，最多 12 个字'
  const same = (members || []).filter((item) => normalized(item) === name)
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0) ||
      memberId(a).localeCompare(memberId(b)))
  return same.length > 1 && memberId(same[0]) !== memberId(mine)
    ? '称呼与其他成员重复，请修改后再继续使用多人版' : ''
}

async function assertAllowed(db, member) {
  const result = await db.collection('members').where({ shopId: member.shopId }).limit(100).get()
  const problem = issue(member, result.data || [])
  if (!problem) return
  const error = new Error(problem)
  error.code = 'NAME_CONFLICT'
  throw error
}

module.exports = { issue, assertAllowed }
