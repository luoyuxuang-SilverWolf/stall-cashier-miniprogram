const MAX_LENGTH = 12
const NAME_PATTERN = /^[A-Za-z0-9\u3400-\u4DBF\u4E00-\u9FFF]+$/

function validate(value) {
  const name = String(value || '').trim()
  if (!name) return { ok: false, name, message: '请输入称呼' }
  if (name.length > MAX_LENGTH) {
    return { ok: false, name, message: '称呼最多 12 个字' }
  }
  if (!NAME_PATTERN.test(name)) {
    return { ok: false, name, message: '称呼只能包含中文、英文字母和数字' }
  }
  return { ok: true, name, normalized: name.toLowerCase(), message: '' }
}

module.exports = { MAX_LENGTH, validate }
