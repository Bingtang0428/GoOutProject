// ============================================================
// 交通方式元数据(全站唯一来源)
//  - 计划级 TRAVEL_MODES:决定默认交通方式、模块标题与文案
//  - 路段级 LEG_MODES:路线/交通规划里每段可选的具体方式
// 新增一种方式时,只需在这里加一条,界面大致自动适配。
// ============================================================

/** 计划级出行方式(建计划时选择,可随时改) */
export const TRAVEL_MODES = [
  { key: 'drive', label: '自驾', icon: 'fa-car-side', desc: '自己开车,按天排路书与油耗' },
  { key: 'transit', label: '公共交通', icon: 'fa-train-subway', desc: '高铁/飞机 + 城市公交地铁' },
  { key: 'walk', label: '徒步/骑行', icon: 'fa-person-hiking', desc: '以脚步为主,里程与用时优先' },
  { key: 'tour', label: '跟团/包车', icon: 'fa-van-shuttle', desc: '省心跟团或包车,重点是行程与集合' }
]

/** 路段级交通方式 */
export const LEG_MODES = [
  { key: 'car', label: '自驾', icon: 'fa-car-side', color: '#B75973', minKey: 'drive_min', road: true, toll: true },
  { key: 'transit', label: '公交地铁', icon: 'fa-bus', color: '#4C8BF5', short: '公交', minKey: 'transit_min' },
  { key: 'walk', label: '步行', icon: 'fa-person-walking', color: '#3DA97C', minKey: 'walk_min' },
  { key: 'rail', label: '高铁/火车', icon: 'fa-train', color: '#8E44AD', short: '高铁', intercity: true },
  { key: 'flight', label: '飞机', icon: 'fa-plane', color: '#EB7A5E', intercity: true },
  { key: 'bus', label: '大巴/班车', icon: 'fa-van-shuttle', color: '#DFA124', short: '大巴', intercity: true },
  { key: 'charter', label: '包车', icon: 'fa-car-rear', color: '#9B6BD9', minKey: 'drive_min' },
  { key: 'other', label: '其他', icon: 'fa-circle-dot', color: '#8A8F98' }
]

const TRAVEL_MAP = Object.fromEntries(TRAVEL_MODES.map((m) => [m.key, m]))
const LEG_MAP = Object.fromEntries(LEG_MODES.map((m) => [m.key, m]))

/** 计划级出行方式(旧数据没有该字段 → 视为自驾,行为与以前完全一致) */
export function planTravelMode(plan) {
  const k = plan?.travel_mode
  return TRAVEL_MAP[k] ? k : 'drive'
}

export function planModeMeta(plan) {
  return TRAVEL_MAP[planTravelMode(plan)]
}

export function isDrivePlan(plan) {
  return planTravelMode(plan) === 'drive'
}

/** 路段方式元数据(未设置 → 自驾,兼容历史数据) */
export function legModeMeta(key) {
  return LEG_MAP[key] || LEG_MAP.car
}

export function legModeLabel(key) {
  return legModeMeta(key).label
}

/** 新增路段的默认方式:跟随计划的出行方式 */
export function defaultLegMode(plan) {
  const k = planTravelMode(plan)
  if (k === 'walk') return 'walk'
  if (k === 'transit') return 'transit'
  if (k === 'tour') return 'charter'
  return 'car'
}

/**
 * 路段用时(分钟):按方式取对应字段,兜底通用 leg_min。
 * 兼容历史上的 drive_min(自驾段唯一字段)。
 */
export function legMinutes(leg) {
  if (!leg) return null
  const meta = legModeMeta(leg.mode || 'car')
  const own = meta.minKey ? Number(leg[meta.minKey]) : NaN
  if (Number.isFinite(own) && own > 0) return own
  for (const k of ['leg_min', 'drive_min', 'transit_min', 'walk_min']) {
    const v = Number(leg[k])
    if (Number.isFinite(v) && v > 0) return v
  }
  return null
}

/** 是否城际交通(高铁/飞机/大巴):需要车次、票价、预订状态 */
export function isIntercity(mode) {
  return Boolean(legModeMeta(mode).intercity)
}

/** 是否路面交通(可算路网/过路费/途经道路) */
export function isRoadMode(mode) {
  const k = mode || 'car'
  return k === 'car' || k === 'charter'
}

/** 模块标题:自驾计划沿用旧文案,其它计划称「交通规划」 */
export function transportSectionTitle(plan) {
  return isDrivePlan(plan) ? '自驾规划' : '交通规划'
}

/** 模块图标 */
export function transportSectionIcon(plan) {
  return isDrivePlan(plan) ? 'fa-car-side' : 'fa-route'
}

/** 单段用时/里程的一句话摘要,如「公交约 32分钟 · 8.4km」 */
export function fmtLegSummary(leg) {
  if (!leg) return ''
  const meta = legModeMeta(leg.mode || 'car')
  const min = legMinutes(leg)
  const km = Number(leg.km)
  const parts = []
  if (min) parts.push(`${meta.short || meta.label}约 ${min} 分钟`)
  if (Number.isFinite(km) && km > 0) parts.push(`${km} km`)
  return parts.join(' · ')
}
