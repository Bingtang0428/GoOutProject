// ============================================================
// 区域判定:国内 / 海外
//  - isInChina(lat,lng):粗粒度国界框,用于决定坐标是否要转 GCJ-02
//  - looksOverseas(text):从计划名/目的地/城市文本判断是否境外行程
//  - planScope(plan):返回 'cn' | 'global',供地理编码与底图选择使用
// 判定只影响「默认值」,用户仍可在选点器里手动切换国内/全球搜索。
// ============================================================

/** 中国大致围框(含港澳台)。框外视为海外,不做 GCJ 偏移 */
export function isInChina(lat, lng) {
  const la = Number(lat)
  const ln = Number(lng)
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false
  return ln >= 73.4 && ln <= 135.1 && la >= 3.8 && la <= 53.6
}

/** 常见海外国家/城市关键词(中文) */
const OVERSEAS_WORDS = [
  '日本', '东京', '大阪', '京都', '神户', '奈良', '北海道', '札幌', '冲绳', '福冈', '名古屋', '横滨', '箱根',
  '韩国', '首尔', '釜山', '济州', '泰国', '曼谷', '清迈', '普吉', '新加坡', '马来西亚', '吉隆坡', '沙巴',
  '越南', '河内', '胡志明', '岘港', '印尼', '巴厘岛', '雅加达', '菲律宾', '马尼拉', '长滩',
  '美国', '纽约', '洛杉矶', '旧金山', '夏威夷', '拉斯维加斯', '加拿大', '温哥华', '多伦多',
  '英国', '伦敦', '爱丁堡', '法国', '巴黎', '尼斯', '德国', '柏林', '慕尼黑', '意大利', '罗马', '米兰',
  '威尼斯', '佛罗伦萨', '西班牙', '马德里', '巴塞罗那', '葡萄牙', '里斯本', '荷兰', '阿姆斯特丹',
  '瑞士', '苏黎世', '因特拉肯', '奥地利', '维也纳', '希腊', '雅典', '土耳其', '伊斯坦布尔',
  '埃及', '开罗', '迪拜', '阿联酋', '澳大利亚', '澳洲', '悉尼', '墨尔本', '新西兰', '奥克兰',
  '俄罗斯', '莫斯科', '海参崴', '印度', '新德里', '马尔代夫', '斯里兰卡', '尼泊尔',
  '冰岛', '挪威', '瑞典', '丹麦', '芬兰', '捷克', '布拉格', '匈牙利', '布达佩斯', '波兰',
  '南非', '阿根廷', '秘鲁', '智利', '墨西哥', '巴西'
]

/** 常见海外国家/城市关键词(英文,小写匹配) */
const OVERSEAS_WORDS_EN = [
  'japan', 'tokyo', 'osaka', 'kyoto', 'kobe', 'nara', 'hokkaido', 'sapporo', 'okinawa', 'fukuoka', 'nagoya',
  'korea', 'seoul', 'busan', 'jeju', 'thailand', 'bangkok', 'chiang mai', 'phuket', 'singapore',
  'malaysia', 'kuala lumpur', 'vietnam', 'hanoi', 'saigon', 'bali', 'jakarta', 'philippines', 'manila',
  'usa', 'united states', 'new york', 'los angeles', 'san francisco', 'hawaii', 'las vegas',
  'canada', 'vancouver', 'toronto', 'uk', 'london', 'edinburgh', 'france', 'paris', 'nice',
  'germany', 'berlin', 'munich', 'italy', 'rome', 'milan', 'venice', 'florence', 'spain', 'madrid',
  'barcelona', 'portugal', 'lisbon', 'netherlands', 'amsterdam', 'switzerland', 'zurich',
  'austria', 'vienna', 'greece', 'athens', 'turkey', 'istanbul', 'egypt', 'cairo', 'dubai', 'uae',
  'australia', 'sydney', 'melbourne', 'new zealand', 'auckland', 'russia', 'moscow', 'india', 'delhi',
  'maldives', 'sri lanka', 'nepal', 'iceland', 'norway', 'sweden', 'denmark', 'finland',
  'czech', 'prague', 'hungary', 'budapest', 'poland', 'south africa', 'argentina', 'peru', 'chile',
  'mexico', 'brazil'
]

const CJK_RE = /[\u4e00-\u9fa5]/

/** 文本是否指向海外(命中关键词,或纯拉丁字母且无中文) */
export function looksOverseas(text) {
  const s = String(text || '').trim().toLowerCase()
  if (!s) return false
  if (OVERSEAS_WORDS.some((w) => s.includes(w.toLowerCase()))) return true
  if (OVERSEAS_WORDS_EN.some((w) => s.includes(w))) return true
  // 纯英文/数字(≥3 字符)且不含中文:多半是海外地名(USJ / Namba / Shinjuku…)
  if (!CJK_RE.test(s) && /[a-z]{3,}/.test(s)) return true
  return false
}

/**
 * 计划级区域:'global' 海外 / 'cn' 国内。
 * 依次看 目的地、集合城市、计划名;任一条像海外就按海外处理。
 */
export function planScope(plan) {
  if (!plan) return 'cn'
  const fields = [plan.destination, plan.start_city, plan.name]
  if (fields.some((f) => looksOverseas(f))) return 'global'
  return 'cn'
}

/** 一组点里是否有落在国界框外的(用于底图自动切换) */
export function anyOutsideChina(points) {
  const list = (points || []).filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng))
  if (!list.length) return false
  return list.some((p) => !isInChina(p.lat, p.lng))
}
