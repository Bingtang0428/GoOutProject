// Cloudflare Pages Function:地点检索服务端代理
//  - 国内:高德 Web 服务(geocode/geo、place/text)
//  - 海外:Photon(OSM/komoot,免 key),失败时退回 Nominatim
// 用法: /api/geocode?type=place|geo&q=xxx&city=xxx&scope=cn|global|auto
//   scope=cn  → 只用高德(国内语义最准)
//   scope=global → 只用 OSM 系(避免"大阪城→达坂城"这类国内误匹配)
//   scope=auto → 先高德,无结果再走 OSM
// 安全:AMAP_KEY 只保存在 Pages 环境变量,不暴露给浏览器
// 注意:本文件不参与本地 Vite 构建,由 Cloudflare 自动部署为 /api/geocode
import { json, amapReason } from '../lib/amap.js'

const UA = 'tutu-travel-planner/1.0 (+https://gooutproject.pages.dev)'

/* 简单的进程内缓存:选点器输入有 350ms 防抖,但仍可能重复请求 */
const cache = new Map()
const CACHE_TTL = 30 * 60 * 1000
function cacheGet(key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL) {
    cache.delete(key)
    return null
  }
  return hit.value
}
function cacheSet(key, value) {
  if (cache.size > 300) cache.clear()
  cache.set(key, { at: Date.now(), value })
}

async function fetchJson(url, headers = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 9000)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: ctrl.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Photon(komoot):全球 POI 检索,无需 key,返回 GeoJSON */
async function photonSearch(q, limit = 10) {
  const u = new URL('https://photon.komoot.io/api/')
  u.searchParams.set('q', q)
  u.searchParams.set('limit', String(limit))
  const j = await fetchJson(u.toString())
  const feats = j?.features || []
  return feats
    .map((f) => {
      const p = f.properties || {}
      const coords = f.geometry?.coordinates || []
      const lng = Number(coords[0])
      const lat = Number(coords[1])
      const name = p.name || p.street || q
      const region = [p.city || p.district, p.state, p.country].filter(Boolean).join(' · ')
      return {
        name,
        label: region ? `${name} · ${region}` : name,
        address: [p.street, p.district].filter(Boolean).join(' '),
        lat,
        lng,
        source: 'osm',
        country: String(p.countrycode || '').toUpperCase()
      }
    })
    .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng))
}

/** Nominatim:Photon 无结果时的兜底 */
async function nominatimSearch(q, limit = 8) {
  const u = new URL('https://nominatim.openstreetmap.org/search')
  u.searchParams.set('format', 'jsonv2')
  u.searchParams.set('limit', String(limit))
  u.searchParams.set('q', q)
  u.searchParams.set('addressdetails', '1')
  const arr = await fetchJson(u.toString())
  if (!Array.isArray(arr)) return []
  return arr
    .map((r) => {
      const name = r.name || String(r.display_name || '').split(',')[0] || q
      return {
        name,
        label: r.display_name || name,
        address: r.display_name || '',
        lat: Number(r.lat),
        lng: Number(r.lon),
        source: 'osm',
        country: String(r.address?.country_code || '').toUpperCase()
      }
    })
    .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng))
}

async function globalSearch(q, limit = 10) {
  const key = `g:${q}:${limit}`
  const hit = cacheGet(key)
  if (hit) return hit
  let list = await photonSearch(q, limit)
  if (!list.length) list = await nominatimSearch(q, Math.min(limit, 8))
  cacheSet(key, list)
  return list
}

async function amapPlace(q, city, key) {
  const params = new URLSearchParams({
    key,
    keywords: q,
    offset: '20',
    page: '1',
    extensions: 'base',
    citylimit: 'false'
  })
  if (city) params.set('city', city)
  const data = await fetchJson(`https://restapi.amap.com/v3/place/text?${params.toString()}`)
  if (!data || data.status !== '1') return []
  return (data.pois || []).map((p) => {
    const [lng, lat] = String(p.location || '0,0').split(',').map(Number)
    const region = [p.pname, p.cityname && p.cityname !== p.pname ? p.cityname : '', p.adname]
      .filter(Boolean)
      .join(' · ')
    return {
      name: p.name,
      label: `${p.name} · ${region}${p.address ? ` · ${p.address}` : ''}`,
      address: p.address || '',
      lat,
      lng,
      source: 'amap',
      country: 'CN'
    }
  })
}

async function amapGeo(q, city, key) {
  const params = new URLSearchParams({ key, address: q })
  if (city) params.set('city', city)
  const data = await fetchJson(`https://restapi.amap.com/v3/geocode/geo?${params.toString()}`)
  const first = data?.geocodes?.[0]
  if (data?.status !== '1' || !first) return null
  const [lng, lat] = String(first.location).split(',').map(Number)
  return { source: 'amap', location: { lat, lng }, label: first.formatted_address || '' }
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url)
  const type = url.searchParams.get('type') || 'place'
  const q = (url.searchParams.get('q') || '').trim()
  const city = (url.searchParams.get('city') || '').trim()
  const scope = url.searchParams.get('scope') || 'auto'
  const key = context.env.AMAP_KEY

  if (!q) return json({ ok: false, reason: 'empty', candidates: [], location: null })

  const wantAmap = scope !== 'global'
  const wantGlobal = scope !== 'cn'

  /* ---------- 坐标解析 ---------- */
  if (type === 'geo') {
    if (wantAmap && key) {
      const hit = await amapGeo(q, city, key)
      if (hit) return json({ ok: true, ...hit })
      if (scope === 'cn') return json({ ok: false, reason: 'no_result', location: null })
    }
    if (wantGlobal) {
      const list = await globalSearch(q, 5)
      const first = list[0]
      if (first) {
        return json({
          ok: true,
          source: 'osm',
          location: { lat: first.lat, lng: first.lng },
          label: first.label
        })
      }
    }
    return json({ ok: false, reason: key ? 'no_result' : 'no_key', location: null })
  }

  /* ---------- POI 检索 ---------- */
  if (wantAmap && key) {
    const list = await amapPlace(q, city, key)
    if (list.length) return json({ ok: true, source: 'amap', candidates: list })
    if (scope === 'cn') return json({ ok: true, source: 'amap', candidates: [] })
  }
  if (wantGlobal) {
    const list = await globalSearch(q, 10)
    if (list.length) return json({ ok: true, source: 'osm', candidates: list })
    return json({ ok: true, source: 'osm', candidates: [], reason: key ? 'no_result' : 'no_key' })
  }
  return json({ ok: false, reason: 'no_key', candidates: [] })
}
