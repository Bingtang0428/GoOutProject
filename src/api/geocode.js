// ============================================================
// 地点服务
//  - 国内:高德(经本站 /api/geocode 服务端代理,AMAP_KEY 不外泄)
//  - 海外:同一接口的 OSM 分支(Photon / Nominatim),坐标本身即 WGS84
//  - scope='cn' 高德 / 'global' OSM / 'auto' 先高德后 OSM
//    选点器默认按计划区域自动选择,用户也可手动切换
// ============================================================
import { isSupabase } from '@/api/supabase'
import { isInChina } from '@/utils/region'

const cache = new Map() // key -> {lat,lng} | null

const STOP_WORDS = ['取车', '入住', '觅食', '汇合', '集合', '返程', '停车', '打卡', '看日出', '午饭', '午餐', '回程', '出发']

/** 清理地点描述:去掉括号、备注与动作词,保留可搜索地理名称 */
export function cleanQuery(raw) {
  let s = String(raw || '')
  s = s.replace(/[（(].*?[)）]/g, '').trim()
  const parts = s.split(/[·•|,，、]/).map((x) => x.trim()).filter(Boolean)
  const head = parts[0] || ''
  const isHeadAction = STOP_WORDS.some((w) => head === w || head.endsWith(w))
  let q = isHeadAction && parts.length > 1 ? parts.slice(1).join('') : head
  for (const w of STOP_WORDS) {
    if (q.endsWith(w) && q.length > w.length + 1) q = q.slice(0, -w.length).trim()
  }
  return q
}

function proxyUrl(type, q, hint, scope) {
  const u = new URL('/api/geocode', window.location.origin)
  u.searchParams.set('type', type)
  u.searchParams.set('q', q)
  if (hint) u.searchParams.set('city', hint)
  if (scope) u.searchParams.set('scope', scope)
  return u.toString()
}

/** 高德(GCJ-02)→ WGS84(迭代反解);境外坐标原样返回 */
export function gcj2wgs(lat, lng) {
  if (!isInChina(lat, lng)) return { lat, lng }
  let wLat = lat
  let wLng = lng
  for (let i = 0; i < 4; i++) {
    const g = wgs2gcj(wLat, wLng)
    wLat += lat - g.lat
    wLng += lng - g.lng
  }
  return { lat: wLat, lng: wLng }
}

/** 带超时与重试的 fetch(高德代理偶发抖动时更稳) */
async function fetchJson(url, { retries = 2, timeout = 8000 } = {}) {
  let lastErr = null
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeout)
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' })
      clearTimeout(t)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json()
    } catch (e) {
      clearTimeout(t)
      lastErr = e
      if (i < retries) await new Promise((r) => setTimeout(r, 300 * (i + 1)))
    }
  }
  throw lastErr || new Error('request failed')
}

/**
 * 精确选点:返回候选列表,失败返回 []
 * @param {string} raw
 * @param {string} hint 计划集合城市(国内消歧)
 * @param {'cn'|'global'|'auto'} scope 检索范围
 */
export async function searchPlaces(raw, hint = '', scope = 'cn') {
  const q = cleanQuery(raw)
  if (!q || q.length < 2) return []
  if (!isSupabase) return [] // 本地演示:无代理,不猜测
  try {
    // 先带城市消歧;无结果时去掉城市再搜一次(避免城市名限制过死导致空结果)
    let j = await fetchJson(proxyUrl('place', q, hint, scope))
    if ((!j?.ok || !j.candidates?.length) && hint && scope !== 'global') {
      j = await fetchJson(proxyUrl('place', q, '', scope))
    }
    if (j?.ok && Array.isArray(j.candidates)) {
      // 只有高德是 GCJ-02;OSM 系本身即 WGS84,原样返回
      return j.candidates
        .map((c) => {
          const w = c.source === 'amap' ? gcj2wgs(c.lat, c.lng) : { lat: Number(c.lat), lng: Number(c.lng) }
          return { ...c, lat: w.lat, lng: w.lng }
        })
        .slice(0, 10)
    }
    return []
  } catch {
    return []
  }
}

/**
 * 坐标解析:成功返回 {lat,lng};失败返回 null(不猜测)
 * @param {string} raw
 * @param {object} [opts]  { hint, scope }
 */
export async function geocodePlace(raw, opts = {}) {
  const q = cleanQuery(raw)
  if (!q) return null
  const scope = opts.scope || 'cn'
  const hint = (opts.hint || '').replace(/(市|省)$/, '')
  const key = `${scope}|${hint ? hint + '>' : ''}${q}`
  if (cache.has(key)) return cache.get(key)
  if (!isSupabase) return null
  try {
    const j = await fetchJson(proxyUrl('geo', q, opts.hint || '', scope))
    if (j?.ok && j.location?.lat != null && j.location?.lng != null) {
      const w = j.source === 'amap' ? gcj2wgs(j.location.lat, j.location.lng) : j.location
      cache.set(key, w)
      return w
    }
    cache.set(key, null)
    return null
  } catch {
    return null
  }
}

/** 导航链接:国内高德,境外 Google 地图(可按 scope 或坐标自动判断) */
export function navUrl(place, wgs, scope = '') {
  const name = encodeURIComponent(place || '')
  const hasCoord = wgs && typeof wgs.lat === 'number' && typeof wgs.lng === 'number'
  const overseas = scope === 'global' || (hasCoord && !isInChina(wgs.lat, wgs.lng))
  if (overseas) {
    if (hasCoord) return `https://www.google.com/maps/search/?api=1&query=${wgs.lat},${wgs.lng}`
    return `https://www.google.com/maps/search/?api=1&query=${name}`
  }
  if (hasCoord) {
    const g = wgs2gcj(wgs.lat, wgs.lng)
    return `https://uri.amap.com/navigation?to=${g.lng},${g.lat}&toName=${name}&mode=car`
  }
  return `https://uri.amap.com/search?keyword=${name}`
}

/* ---------------- WGS84 → GCJ-02(火星坐标) ---------------- */
const PI = Math.PI
const A = 6378245.0
const EE = 0.00669342162296594323
function tx(x, y) {
  let r =
    300.1 +
    x -
    100 * Math.sin((12 * x * PI) / 180) * Math.cos((6 * x * PI) / 180) -
    50 * Math.cos((x * PI) / 180) * Math.sin((x * PI) / 180)
  r +=
    20 * Math.sin((6 * x * PI) / 180) * Math.cos((6 * x * PI) / 180) +
    10 * Math.sin((5 * x * PI) / 180) * Math.cos((3 * x * PI) / 180)
  r -= 15 * Math.sin((40 * x * PI) / 180) * Math.cos((40 * x * PI) / 180)
  return r
}
function ty(x, y) {
  let r =
    300.1 -
    x -
    100 * Math.sin((6 * x * PI) / 180) * Math.cos((12 * x * PI) / 180) -
    50 * Math.cos((x * PI) / 180) * Math.sin((x * PI) / 180)
  r +=
    20 * Math.sin((12 * x * PI) / 180) * Math.cos((6 * x * PI) / 180) +
    10 * Math.sin((3 * x * PI) / 180) * Math.cos((15 * x * PI) / 180)
  r -= 15 * Math.sin((60 * x * PI) / 180) * Math.cos((30 * x * PI) / 180)
  return r
}
function wgs2gcj(lat, lng) {
  // ★ 只在中国境内做 GCJ-02 偏移;境外 GCJ 与 WGS 一致,硬算会产生数百米误差
  if (!isInChina(lat, lng)) return { lat, lng }
  let dLat = tx(lng - 105.0, lat - 35.0)
  let dLng = ty(lng - 105.0, lat - 35.0)
  const radLat = (lat / 180) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLng = (dLng * 180) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return { lat: lat + dLat, lng: lng + dLng }
}
export { wgs2gcj }
