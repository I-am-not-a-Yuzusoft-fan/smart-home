// Parse quantities only. Object resolution, permissions and the valid movement
// range belong to the caller. In particular, never coerce "一点" to a number.
const digit = '[0-9０-９零〇一二两三四五六七八九]'
const numeral = '[0-9０-９零〇一二两三四五六七八九十百千]'
const small =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  )
const decades = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ')
const single = `(?:${small.slice(1, 10).join('|')})`
const pair = `(?:${small.join('|')}|(?:${decades.join('|')})(?:[ -]${single})?)`
const english = `(?:${single} hundred(?: (?:and )?${pair})?|${pair}|(?:half|quarter)(?:\\s+a)?)`
const amount = `(?:${numeral}{1,14}(?:[.．点]${digit}{1,6})?|半|\\b${english}\\b)`

function quantity(raw: string, decimalDigits = false) {
  const s = raw.normalize('NFKC').toLowerCase()
  // “一两米” gives a range, while the trailing “二五” in “一米二五” gives hundredths.
  if (!decimalDigits && /^[一二两三四五六七八九]{2,}$/.test(s)) return NaN
  if (s === '半' || s.startsWith('half')) return 0.5
  if (s.startsWith('quarter')) return 0.25
  if (/^[a-z]/.test(s)) {
    let n = 0
    for (const word of s.split(/[ -]+/)) {
      if (word === 'hundred') n *= 100
      else if (word !== 'and') n += small.includes(word) ? small.indexOf(word) : (decades.indexOf(word) + 2) * 10
    }
    return n
  }

  const [whole, decimal] = s
    .replaceAll('两', '二')
    .replaceAll('〇', '零')
    .replace(/[零一二三四五六七八九]/g, (d) => String('零一二三四五六七八九'.indexOf(d)))
    .split(/[点.]/)
  const fraction = decimal ? Number('0.' + decimal) : 0
  if (/^\d+$/.test(whole)) return Number(whole) + fraction
  // Spoken 一百八 means 180. For 108 the intervening zero is explicit.
  const parts = whole.replace(/百([1-9])$/, '百$1十').match(/^(?:([1-9])千)?(?:0?([1-9])百)?(?:0?([1-9]?)十)?0?(\d)?$/)
  if (!parts) return NaN
  const [, thousands = '0', hundreds = '0', tens = '0', ones = '0'] = parts
  return Number(thousands + hundreds + (tens || '1') + ones) + fraction
}

const cm = '(?:厘米|公分|(?:cm|centimet(?:er|re)s?)(?![a-z²³]))'
const meter = '(?:米(?!家)|公尺|(?:m|met(?:er|re)s?)(?![a-z²³]))'
// 一米二 = 120 cm, but 一米二厘米 = 102 cm. Consume explicit units first.
const tail = `(?:\\s*(${amount})\\s*${cm}|(?<=米)(半|${digit}?十${digit}?|${digit}{1,2})(?!${numeral}|米))?`
const distance = new RegExp(`(?<!${numeral}|[.．点]|分之)(${amount})\\s*(?:(${cm})|${meter}${tail})(?!\\d)`, 'gi')

export function normalizeDistances(text: string): string {
  return text.replace(distance, (match, value, centimeters, extra, shorthand) => {
    let n = quantity(value) * (centimeters ? 1 : 100)
    if (extra) n += quantity(extra)
    if (shorthand)
      n += shorthand === '半' ? 50 : quantity(shorthand, true) * (shorthand.length === 1 && shorthand !== '十' ? 10 : 1)
    return Number.isFinite(n) ? Number(n.toFixed(6)) + 'cm' : match
  })
}

const angle = new RegExp(
  `(?<!${numeral}|[.点]|分之)([+负-]?)(?:(${numeral}{1,5})分之)?(${amount})\\s*(度|°|degrees?\\b|deg\\b|圈|turns?\\b|revolutions?\\b)`,
  'gi',
)
const rotation =
  /旋转|转(?!移|换|发)|顺时针|逆时针|朝向|角度|\b(?:rotate|rotation|turn|clockwise|counter[ -]?clockwise|anticlockwise|ccw|cw)\b/
const unclear =
  /[?？吗]|可否|能否|能不能|不要|不用|(?<!识)别|暂不|先不|不旋转|不转|不需要|不想|取消|禁止|请勿|如果|要是|怎么|怎样|还是|或|左右|大概|大约|温度|色温|[~～/]|[0-9零一二两三四五六七八九十]\s*(?:到|至|-|to\b)/
const unclearEnglish = /\b(?:or|not|never|don't|if|how|about|around|turn (?:on|off))\b/
const counterclockwise = /逆时针|左转|(?:向|往|朝)左|\b(?:left|counter[ -]?clockwise|anticlockwise|ccw)\b/
const clockwise = /顺时针|右转|(?:向|往|朝)右|\b(?:right|clockwise|cw)\b/
const absolute = /(?:(?:转|朝向|角度|调|设|设置|调整)\s*(?:到|至|成|为|是)|\bto)\s*$/

// Preserve the noun phrase when deciding whether a turn is a continuation
// ("再转九十度") or describes a new object ("把过滤空气的那台转九十度").
export function rotationSubject(text: string) {
  return text
    .normalize('NFKC')
    .replace(angle, '')
    .replace(/(?:顺|逆)时针|旋转|转动|转(?:到|至|成|为)?|角度|朝向|rotate|turn|(?:counter)?clockwise/gi, '')
}

export function requestedRotation(text: string, current: number): number | undefined {
  const s = text.normalize('NFKC').toLowerCase()
  if (!Number.isFinite(current) || !rotation.test(s) || unclear.test(s) || unclearEnglish.test(s)) return
  const matches = [...s.matchAll(angle)]
  if (matches.length !== 1) return
  const [, sign, divisor, value, unit] = matches[0]
  const amount = (quantity(value) / (divisor ? quantity(divisor) : 1)) * (/圈|turn|revolution/.test(unit) ? 360 : 1)
  if (!Number.isFinite(amount)) return
  const left = counterclockwise.test(s)
  const right = clockwise.test(s.replace(counterclockwise, ''))
  if ((left && right) || (sign && (left || right))) return
  const start = absolute.test(s.slice(0, matches[0].index)) ? 0 : current
  const degrees = start + (left || sign === '-' || sign === '负' ? -amount : amount)
  return Number((((degrees % 360) + 360) % 360).toFixed(6)) % 360
}
