<script setup>
// ============================================================
// 路线规划
//  - 「列表」:时间轴逐日展示目的地
//  - 「地图」:Leaflet(OSM) 展示整条路线,每日节点同色圆点标记,
//    按顺序连线;缺失坐标的地点会调用 Nominatim 逆地理补全后存储
//  - 「建议」:每个目的地可提出建议,流转 open → accepted → done 闭环
// Props: plan / canEdit(参与者及以上才有写权限,围观者只读)
// ============================================================
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRoute } from 'vue-router'
import { useContentStore } from '@/stores/content'
import { useAuthStore } from '@/stores/auth'
import { usePresenceStore } from '@/stores/presence'
import { fmtDay, dayIndex, eachDayISO, parseISO } from '@/utils/date'
import { uid, PASTEL_GRADS, memberOf } from '@/utils/misc'
import { geocodePlace, navUrl, wgs2gcj, gcj2wgs } from '@/api/geocode'
import { fetchDailyWeather, wxMeta, wxTempText } from '@/api/weather'
import { drivingLeg, transitMinutes, fmtMinute, fmtRoadsText, transitLeg, walkingLeg, walkEstimate, distKm } from '@/api/route'
import { legMinutes, legModeMeta, defaultLegMode, isRoadMode, isIntercity, LEG_MODES } from '@/utils/transport'
import { planScope, anyOutsideChina } from '@/utils/region'
import { isSupabase } from '@/api/supabase'
import BaseModal from '@/components/ui/BaseModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseTag from '@/components/ui/BaseTag.vue'
import EmptyState from '@/components/ui/EmptyState.vue'
import Avatar from '@/components/ui/Avatar.vue'
import GeoPlacePicker from '@/components/ui/GeoPlacePicker.vue'
import InfoHint from '@/components/ui/InfoHint.vue'
import { toast } from '@/composables/toast'
import 'leaflet/dist/leaflet.css'

const props = defineProps({
  plan: { type: Object, required: true },
  canEdit: { type: Boolean, default: true }
})

const store = useContentStore()
const auth = useAuthStore()

const days = computed(() => {
  const list = store.rowsOf(props.plan.id, 'days').slice()
  return list.sort((a, b) => a.date.localeCompare(b.date))
})
const totalDest = computed(() => days.value.reduce((n, d) => n + (d.destinations?.length || 0), 0))

/* ---------------- 列表与地图切换 ---------------- */
// 支持深链直达地图:/plan/:id?view=map(与 sec=route 搭配)
const route = useRoute()
const view = ref(route.query.view === 'map' ? 'map' : 'list')
const mapEl = ref(null)
let map = null
let routeLayer = null

function flushMap() {
  if (map) setTimeout(() => map.invalidateSize(), 60)
}

let Lmod = null // Leaflet 模块单例
async function getL() {
  if (!Lmod) Lmod = await import('leaflet')
  return Lmod
}

/* 底图源:优先多组高德中文瓦片(限流自动换同源域名);最后才是国外兜底 */
const TILE_PROVIDERS = [
  {
    url: 'https://webrd0{s}.is.autonavi.com/appmaptile?style=7&x={x}&y={y}&z={z}&lang=zh_cn&size=1&scale=1',
    subdomains: ['1', '2', '3', '4'],
    attribution: '&copy; <a href="https://www.amap.com/">高德地图</a>'
  },
  {
    url: 'https://wprd0{s}.is.autonavi.com/appmaptile?style=7&x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1',
    subdomains: ['1', '2', '3', '4'],
    attribution: '&copy; <a href="https://www.amap.com/">高德地图</a>'
  },
  {
    url: 'https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/">CARTO</a>'
  },
  {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri, TomTom, Garmin'
  }
]
const mapStatus = ref('') // 底图/加载状态提示
const scope = computed(() => planScope(props.plan)) // cn | global(决定检索与底图默认值)
const basemapPref = ref('auto') // auto | amap | osm
const activeBasemap = ref('amap')
let tileFailTimer = null
let mapInAmap = true // 当前底图是否为高德(GCJ 投影):决定绘制前坐标转换
let tileIdx = 0
let leaflet = null

/** 按偏好/坐标选择底图源:海外或存在国界外坐标 → CARTO(OSM) */
function providerIndexFor(pref) {
  if (pref === 'amap') return 0
  if (pref === 'osm') return 2
  if (scope.value === 'global') return 2
  const pts = visItems().map((it) => effCoord(it.dest)).filter(Boolean)
  if (pts.length && anyOutsideChina(pts)) return 2
  return 0
}

function switchTile(L, failMsg = true) {
  if (!map || !L) return
  const next = TILE_PROVIDERS[tileIdx]
  if (!next) {
    mapStatus.value = '底图加载失败,请检查网络后重新打开地图'
    return
  }
  tileIdx++
  const prevAmap = mapInAmap
  mapInAmap = /autonavi/i.test(next.url)
  activeBasemap.value = mapInAmap ? 'amap' : 'osm'
  const opts = { maxZoom: 19, attribution: next.attribution }
  if (next.subdomains) opts.subdomains = next.subdomains
  const layer = L.tileLayer(next.url, opts).addTo(map)
  // ★ 投影变了(高德 GCJ ↔ OSM WGS),已画的折线要按新坐标系重绘
  if (prevAmap !== mapInAmap && routeLayer) {
    setTimeout(() => {
      if (map) drawSegments()
    }, 120)
  }
  let failedOnce = false
  layer.on('tileerror', () => {
    if (failedOnce) return
    failedOnce = true
    if (map) map.removeLayer(layer)
    if (failMsg) mapStatus.value = '切换底图源中…'
    setTimeout(() => switchTile(L), 80)
  })
  clearTimeout(tileFailTimer)
  tileFailTimer = setTimeout(() => {
    // 加载超时兜底:再换一个源
    if (map && TILE_PROVIDERS[tileIdx]) switchTile(L)
  }, 9000)
}

/** 手动切换底图:自动(按坐标判断)/ 高德 / 国际(OSM) */
function setBasemap(v) {
  if (basemapPref.value === v && map) return
  basemapPref.value = v
  if (!map || !leaflet) return
  map.eachLayer((layer) => {
    if (layer instanceof leaflet.TileLayer) map.removeLayer(layer)
  })
  clearTimeout(tileFailTimer)
  tileIdx = providerIndexFor(v)
  switchTile(leaflet, false)
}

async function enterMap() {
  view.value = 'map'
  await nextTick()
  if (!mapEl.value || map) return
  const L = await getL()
  leaflet = L
  mapStatus.value = '地图加载中…'
  map = L.map(mapEl.value, { zoomControl: true, attributionControl: true }).setView([30.9, 118.6], 8)
  // ★ 底图按计划区域/坐标自动选择:海外直接用 OSM 系,避免高德海外空白瓦片
  tileIdx = providerIndexFor(basemapPref.value)
  mapInAmap = /autonavi/i.test(TILE_PROVIDERS[tileIdx].url)
  activeBasemap.value = mapInAmap ? 'amap' : 'osm'
  switchTile(L, false)
  routeLayer = L.layerGroup().addTo(map)
  await paintRoute()
  mapStatus.value = ''
}

async function leaveMap() {
  view.value = 'list'
  clearTimeout(tileFailTimer)
  if (map) {
    map.remove()
    map = null
    routeLayer = null
  }
}

/** 平整所有日期下的地点,生成 [dayIdx, day, dest] 序列 */
function flattenDests() {
  const out = []
  days.value.forEach((day, di) => {
    ;(day.destinations || []).forEach((d) => out.push({ di, day, dest: d }))
  })
  return out
}

/* ---------------- 路段时长自动计算(自驾 OSRM / 公交估算) ---------------- */
const calcBusy = reactive({}) // destId -> true
const extras = new Map() // 只读视角下仅本地展示的临时坐标 destId -> {lat,lng}
const autoRounds = reactive({}) // planId -> 自动重试轮数
const autoRun = ref(false) // 是否正在后台批量计算
const legNote = ref('')
let noteTimer = null
let autoTimer = null

/** 写坐标:围观者(只读)只放临时缓存不落库 */
function persistCoord(it, c) {
  if (!c) return
  extras.set(it.dest.id, c)
  if (props.canEdit) {
    store.updateDestinationFields(props.plan.id, it.day.date, it.dest.id, { lat: c.lat, lng: c.lng })
  }
}

/** 目的地有效坐标(库内数值优先,其次本会话临时定位) */
function effCoord(dest) {
  if (typeof dest?.lat === 'number' && typeof dest?.lng === 'number') return { lat: dest.lat, lng: dest.lng }
  return extras.get(dest?.id) || null
}

async function coordOf(it) {
  const have = effCoord(it.dest)
  if (have) return have
  const c = await geocodePlace(it.dest.place, { hint: props.plan.start_city, scope: scope.value })
  persistCoord(it, c)
  return c
}

/** 自动计算“上一站 → 本站”的时长并写回;按该段的交通方式(自驾/公交/步行)计算 */
async function autoCalcLeg(day, dest) {
  if (calcBusy[dest.id]) return false
  const items = flattenDests()
  const idx = items.findIndex((it) => it.dest.id === dest.id)
  if (idx <= 0) return false // 全程首站没有上一站
  calcBusy[dest.id] = true
  try {
    const prevItem = items[idx - 1]
    const a = await coordOf(prevItem)
    const b = await coordOf({ di: idx, day, dest })
    if (!a || !b) return false
    const mode = dest.mode || 'car'
    const city = (props.plan.start_city || '').replace(/(市|省|自治区|特别行政区)$/, '')

    if (mode === 'walk') {
      let leg = await walkingLeg(a, b)
      if (!leg) leg = walkEstimate(a, b)
      await store.updateDestinationFields(props.plan.id, day.date, dest.id, {
        walk_min: leg.min,
        distance_km: leg.km,
        leg_detail: leg.steps || [],
        leg_geo: leg.geometry?.length ? leg.geometry.map((g) => gcj2wgs(g.lat, g.lng)) : [],
        leg_estimated: !leg.steps?.length
      })
    } else if (mode === 'transit') {
      const leg = await transitLeg(a, b, city)
      if (leg?.fromApi) {
        await store.updateDestinationFields(props.plan.id, day.date, dest.id, {
          transit_min: leg.min,
          distance_km: leg.km,
          transit_detail: leg.steps || [],
          transit_cost: leg.cost || 0,
          leg_geo: leg.geometry?.length ? leg.geometry.map((g) => gcj2wgs(g.lat, g.lng)) : [],
          leg_estimated: false,
          leg_from_api: true,
          leg_error: '',
          leg_seg_count: leg.segCount || 0,
          leg_seg_kinds: leg.segKinds || []
        })
      } else {
        // 无真实公交数据 → 退回自驾 × 系数估算,并记录原因供排查
        const drv = await drivingLeg(a, b)
        if (!drv?.min) return false
        await store.updateDestinationFields(props.plan.id, day.date, dest.id, {
          transit_min: transitMinutes(drv.min),
          distance_km: drv.km ?? null,
          transit_detail: [],
          transit_cost: 0,
          leg_estimated: true,
          leg_from_api: false,
          leg_error: leg?.error || 'no_route'
        })
      }
    } else if (isRoadMode(mode)) {
      const leg = await drivingLeg(a, b)
      if (!leg?.min) return false
      await store.updateDestinationFields(props.plan.id, day.date, dest.id, {
        drive_min: leg.min,
        transit_min: dest.transit_min ?? transitMinutes(leg.min),
        distance_km: leg.km ?? null,
        drive_tolls: leg.tolls ?? null,
        drive_roads: leg.roads || [],
        drive_segs: leg.segs || [],
        drive_geo: leg.geometry?.length ? leg.geometry : []
      })
    } else {
      // 城际交通(高铁/飞机/大巴):没有实时班次,只估算里程,时长手填
      const km = Math.round(distKm(a, b) * 1.1 * 10) / 10
      await store.updateDestinationFields(props.plan.id, day.date, dest.id, {
        distance_km: km,
        leg_estimated: true
      })
    }
    if (view.value === 'map') drawSegments() // 地图同步刷新路段
    return true
  } catch {
    return false
  } finally {
    delete calcBusy[dest.id]
  }
}

/** 该目的地是否已算好当前方式的时长 */
function hasLeg(d) {
  return Boolean(legMinutes(d))
}

/** 该段实际的时长(分钟,按方式取) */
const minOfDest = (d) => legMinutes(d)

/** 该段时长写回哪个字段 */
const minKeyOf = (d) => legModeMeta(d.mode || 'car').minKey || 'leg_min'

/** 手填时长 → 写回对应方式的字段 */
function setMinute(day, d, e) {
  const key = minKeyOf(d)
  const v = e.target.value ? Number(e.target.value) : null
  store.updateDestinationFields(props.plan.id, day.date, d.id, { [key]: v })
}

/** 路线里可选的交通方式(市内 + 城际;包车/其他留给「交通规划」) */
const ROUTE_MODES = LEG_MODES.filter((m) => ['car', 'transit', 'walk', 'rail', 'flight', 'bus'].includes(m.key))

/** 该段方式元数据(模板用) */
const modeMetaOf = (d) => legModeMeta(d.mode || 'car')

/** 切换交通方式后立即重算 */
async function setMode(day, dest, mode) {
  if (dest.mode === mode) return
  await store.updateDestinationFields(props.plan.id, day.date, dest.id, { mode })
  dest.mode = mode
  await autoCalcLeg(day, dest)
}

/** 公交/步行步骤图标 */
function stepIcon(s) {
  const line = String(s?.line || '')
  if (s?.mode === 'WALK' || /步行/.test(line)) return 'fa-person-walking'
  if (/地铁|SUBWAY/i.test(s?.mode) || /地铁/.test(line)) return 'fa-train-subway'
  if (/铁路|火车|RAILWAY/i.test(s?.mode) || /铁路|火车/.test(line)) return 'fa-train'
  if (/轮渡|FERRY/i.test(s?.mode) || /轮渡|船/.test(line)) return 'fa-ship'
  if (/打车|TAXI/i.test(s?.mode)) return 'fa-taxi'
  return 'fa-bus'
}

/** 公交明细里只保留乘车段(隐藏步行段细节) */
function rideSteps(d) {
  return (d?.transit_detail || []).filter((s) => s.mode !== 'WALK' && !/步行/.test(s.line || ''))
}
/** 步行接驳总里程 */
function walkTotal(d) {
  return (d?.transit_detail || [])
    .filter((s) => s.mode === 'WALK' || /步行/.test(s.line || ''))
    .reduce((n, s) => n + (Number(s.walk_m) || 0), 0)
}

/** 公交失败原因 → 可读提示 */
function legErrorText(r) {
  const M = {
    api_not_deployed: '公交服务未部署,请重新部署 Cloudflare Functions',
    no_key: '高德 Key 未配置或不可用',
    no_coord: '缺少坐标',
    demo_mode: '演示模式无公交服务',
    network: '网络异常',
    no_city: '无法识别城市',
    no_route: '该路线暂无公交方案',
    no_transit: '该路线暂无公交方案',
    invalid_coords: '坐标无效',
    no_duration: '公交方案缺少时长'
  }
  return M[r] || r || '未知原因'
}

/** 调整目的地顺序(上移/下移) */
async function moveDest(day, dest, dir) {
  await store.moveDestination(props.plan.id, day.date, dest.id, dir)
  if (view.value === 'map') drawSegments()
}

/* 复制 / 跨天移动 */
const moveFor = ref(null)
function toggleMove(day, d) {
  const k = `${day.date}|${d.id}`
  moveFor.value = moveFor.value === k ? null : k
}
async function copyDest(day, d) {
  if (!props.canEdit) return
  await store.copyDestination(props.plan.id, day.date, d.id)
  if (view.value === 'map') drawSegments()
}
async function doMove(day, d, targetDate) {
  await store.moveDestinationToDay(props.plan.id, day.date, d.id, targetDate)
  moveFor.value = null
  if (view.value === 'map') drawSegments()
}

/** 进入计划后自动优先计算缺失路段时长;遗留未算的会小规模重试几轮 */
function scheduleAutoDurations() {
  if (!props.canEdit || autoRun.value) return
  const pid = props.plan.id
  if (autoRounds[pid] >= 3) return // 一个计划最多自动跑 3 轮
  autoRounds[pid] = (autoRounds[pid] || 0) + 1
  clearTimeout(autoTimer)
  autoTimer = setTimeout(async () => {
    autoRun.value = true
    const items = flattenDests()
    if (items.length < 2) return
    let done = 0
    let fail = 0
    for (let i = 1; i < items.length; i++) {
      const it = items[i]
      if (hasLeg(it.dest)) continue
      ;(await autoCalcLeg(it.day, it.dest)) ? done++ : fail++
      await new Promise((r) => setTimeout(r, 220)) // 温和限速,避免触发风控
    }
    autoRun.value = false
    const left = flattenDests().filter((it, i) => i > 0 && !hasLeg(it.dest))
    if (done || fail) {
      legNote.value = done
        ? `已自动算好 ${done} 段路程时长` + (fail ? `,有 ${fail} 段暂无法定位` : '')
        : '路段自动计算失败,可逐段点击「自动算时长」重试'
      clearTimeout(noteTimer)
      noteTimer = setTimeout(() => (legNote.value = ''), 7000)
    }
    // 有遗留(新地点/偶发失败)且轮次未满 → 稍后自动再补一轮
    if (left.length && autoRounds[pid] < 3) {
      clearTimeout(autoTimer)
      autoTimer = setTimeout(() => scheduleAutoDurations(), 3500)
    }
  }, 900)
}

/* ---------------- 换手 / 司机安排 ---------------- */
const participants = computed(() => (props.plan.members || []).slice())
/** 车辆数量决定每段最多可选几名司机 */
const vehicleCount = computed(() => Math.max(1, store.rowsOf(props.plan.id, 'vehicle').length))

/** 该段司机列表(兼容旧的单个 driver 字段) */
function driversOf(d) {
  if (Array.isArray(d.drivers) && d.drivers.length) return d.drivers
  return d.driver ? [d.driver] : []
}

async function toggleDriver(day, dest, person) {
  const list = driversOf(dest)
  const i = list.findIndex((x) => x.id === person.id)
  let next
  if (i === -1) {
    if (list.length >= vehicleCount.value) return
    next = [...list, { id: person.id, name: person.name }]
  } else {
    next = list.filter((x) => x.id !== person.id)
  }
  await store.updateDestinationFields(props.plan.id, day.date, dest.id, { drivers: next, driver: null })
}

/** 当日累计自驾分钟 ≥240(约 4 小时)时建议换手/休息(只统计路面方式) */
function handoverFor(destId) {
  for (const day of days.value) {
    let acc = 0
    for (const x of day.destinations || []) {
      if (isRoadMode(x.mode || 'car')) acc += Number(x.drive_min) || 0
      if (x.id === destId) {
        if (!legMinutes(x)) return false
        return acc >= 240
      }
    }
  }
  return false
}

const escapeHtml = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/* 地图路段配色:按所属天着色;跨天路段用深色虚线区分 */
const SEG_COLORS = ['#B75973', '#D98A5B', '#2FA184', '#E76F90', '#8B5FC7']

/* 「路网类型」视图配色:按途经道路类型分段着色 */
const ROAD_COLORS = {
  '高速/快速': '#8E44AD',
  国道: '#E67E22',
  省道: '#0E9F6E',
  县道: '#64748B',
  城市道路: '#94A3B8'
}

const mapStyle = ref('day') // day=按天着色 | roads=按路网类型着色
function setMapStyle(v) {
  if (mapStyle.value === v) return
  mapStyle.value = v
  if (map) drawSegments()
}

/** 当前路线上出现的道路类型(供路网图例) */
const presentKinds = computed(() => {
  const set = new Set()
  if (mapStyle.value !== 'roads') return []
  for (const it of visItems()) {
    for (const s of it.dest.drive_segs || []) if (s.kind) set.add(s.kind)
    for (const r of it.dest.drive_roads || []) if (r.kind) set.add(r.kind)
  }
  return [...set]
})

/** 该段在「路网」视图下的绘制片段:[{ pts, kind }],数据不足返回 [] */
function roadPiecesOf(it) {
  const segs = it.dest.drive_segs
  if (Array.isArray(segs) && segs.some((s) => s.pts?.length > 1)) {
    const out = []
    for (const s of segs) {
      const pts = toDrawPts(s.pts)
      if (pts.length > 1) out.push({ pts, kind: s.kind || '' })
    }
    if (out.length) return out
  }
  if (haveGeo(it)) {
    const pts = toDrawPts(geoOf(it))
    const kind = it.dest.drive_roads?.[0]?.kind || ''
    return pts.length > 1 ? [{ pts, kind }] : []
  }
  return []
}

/** 给某段折线挂悬浮信息(方式/时长/途经道路) */
function bindLegTooltip(seg, prev, cur, cross) {
  const min = minOfDest(cur.dest)
  if (!min && !cur.dest.distance_km) return
  const meta = legModeMeta(cur.dest.mode || 'car')
  const parts = []
  if (min) parts.push(`${meta.label}约 ${fmtMinute(min)}`)
  if (cur.dest.distance_km) parts.push(`${cur.dest.distance_km} km`)
  const roads = fmtRoadsText(cur.dest.drive_roads)
  if (roads) parts.push(`经${roads}`)
  seg.bindTooltip(
    `<b>${escapeHtml(prev.dest.place)}</b> → <b>${escapeHtml(cur.dest.place)}</b><br/>` +
      parts.map(escapeHtml).join(' · ') +
      (cross ? '<br/><span style="color:#7a4455">跨天路段</span>' : ''),
    { direction: 'top', opacity: 0.92 }
  )
}

async function paintRoute() {
  if (!map || !routeLayer) return
  const lack = flattenDests().filter((it) => !effCoord(it.dest))
  geoMissing.value = lack.length

  // 逐条补全缺失坐标(Sequential,失败跳过)
  for (const it of lack) {
    const c = await geocodePlace(it.dest.place, { hint: props.plan.start_city, scope: scope.value })
    if (c && map) {
      persistCoord(it, c)
      geoMissing.value--
    }
  }
  await drawSegments()
}

/** 只取已有坐标的目的地(含临时定位),供地图绘制;
 *  高德底图为 GCJ-02 投影,绘制前把 WGS84 库内坐标转 GCJ 对齐底图 */
function visItems() {
  return flattenDests()
    .map((it) => {
      const e = effCoord(it.dest)
      if (!e) return null
      const draw = mapInAmap ? wgs2gcj(e.lat, e.lng) : e
      return { ...it, dest: { ...it.dest, ...e, _wgs: { lat: e.lat, lng: e.lng }, lat: draw.lat, lng: draw.lng } }
    })
    .filter(Boolean)
}

/* ---------------- 路书:Day 切换 + 总里程/总时长 ---------------- */
const mapDay = ref(0) // 0=整体行程,N=第 N 天
const mapDaySwitcher = ref(false)

/** 按天统计里程与时长;dayNum=0 表示整体 */
function legStats(dayNum) {
  let realKm = 0
  let estMinutes = 0
  let hasKm = false
  for (const { di, day, dest } of flattenDests()) {
    if (dayNum > 0 && di + 1 !== dayNum) continue
    const km = Number(dest.distance_km)
    if (Number.isFinite(km) && km > 0) {
      realKm += km
      hasKm = true
    } else {
      estMinutes += Number(legMinutes(dest)) || 0
    }
  }
  const estKm = (estMinutes / 60) * 65
  return {
    realKm: hasKm ? Math.round(realKm) : null,
    estKm: Math.round(estKm),
    minutes: Math.round(realKm ? realKm / (65 / 60) + estMinutes : estMinutes)
  }
}

const mapTotals = computed(() => legStats(mapDay.value))

function setMapDay(n) {
  mapDay.value = n
  if (map) drawSegments()
}

function fmtHours(min) {
  return fmtMinute(min) || '0分钟'
}

/** 该段是否已有真实路线折线(路面用 drive_geo,公交/步行用 leg_geo,WGS84) */
function haveGeo(it) {
  const d = it?.dest
  if (!d) return false
  const drive = Array.isArray(d.drive_geo) && d.drive_geo.length > 1
  const generic = Array.isArray(d.leg_geo) && d.leg_geo.length > 1
  return Boolean(drive || generic)
}

/** 取该段的折线数组(优先路面路网,其次公交/步行路线) */
function geoOf(it) {
  const d = it?.dest
  if (Array.isArray(d?.drive_geo) && d.drive_geo.length > 1) return d.drive_geo
  if (Array.isArray(d?.leg_geo) && d.leg_geo.length > 1) return d.leg_geo
  return []
}

/** 折线坐标投影:底图为高德(GCJ)时逐点转换,否则原样 */
function toDrawPts(geo) {
  if (!Array.isArray(geo) || geo.length < 2) return []
  return mapInAmap ? geo.map((p) => wgs2gcj(p.lat, p.lng)) : geo.map((p) => ({ lat: p.lat, lng: p.lng }))
}

/**
 * 为缺少真实路网的连续路段补取高德路线(逐段串行,克制限流):
 * 参与者自动落库(drive_geo/roads/tolls),围观者仅本会话展示
 */
async function ensureLegGeometries(items) {
  if (!isSupabase) return 0 // 本地演示无高德代理,保留直线兜底
  let n = 0
  for (let i = 1; i < items.length; i++) {
    const cur = items[i]
    if (haveGeo(cur)) continue
    if (!isRoadMode(cur.dest.mode || 'car')) continue // 公交/步行/城际不走路网接口
    const prev = items[i - 1]
    const a = prev.dest._wgs // 库内 WGS84;visItems 已注入
    const b = cur.dest._wgs
    if (!a || !b) continue
    const leg = await drivingLeg(a, b)
    if (!leg?.geometry?.length) continue
    if (props.canEdit) {
      await store.updateDestinationFields(props.plan.id, cur.day.date, cur.dest.id, {
        drive_geo: leg.geometry,
        drive_roads: leg.roads || [],
        drive_segs: leg.segs || [],
        drive_tolls: leg.tolls ?? null
      })
    }
    // 同步到本次绘制用的副本,避免本次仍画直线
    cur.dest.drive_geo = leg.geometry
    cur.dest.drive_roads = leg.roads || []
    cur.dest.drive_segs = leg.segs || []
    n++
  }
  return n
}

/** 按顺序把 单天/跨天 自驾路段画到地图上(遵循 mapDay 过滤);
 *  优先用已存真实路网折线(drive_geo),缺失时自动补取,仍不可用才画直线;
 *  路网视图(style=roads)时按道路类型逐段着色 */
async function drawSegments() {
  if (!map || !routeLayer) return
  const L = await getL()
  const items = visItems().filter((it) => mapDay.value === 0 || it.di + 1 === mapDay.value)
  const missing = items.filter((it, i) => i > 0 && !haveGeo(it) && effCoord(it.dest) && effCoord(items[i - 1].dest))
  if (missing.length && isSupabase && !mapStatus.value) mapStatus.value = '正在获取真实路网路线…'
  const got = missing.length ? await ensureLegGeometries(items) : 0
  if (!map) return
  if (got && mapStatus.value) mapStatus.value = ''
  if (missing.length && !got && isSupabase) mapStatus.value = '路网获取暂不可用,已画直线兜底'
  routeLayer.clearLayers()
  items.forEach((it) => addMarker(L, it))
  const pts = items.map((it) => [it.dest.lat, it.dest.lng])
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1]
    const cur = items[i]
    const cross = prev.di !== cur.di // 跨天自驾路段

    if (mapStyle.value === 'roads') {
      // —— 路网类型视图:逐段按类型着色;无分段数据时整段用主导类型色
      const pieces = roadPiecesOf(cur)
      if (!pieces.length) {
        const seg = L.polyline([pts[i - 1], pts[i]], {
          color: '#B75973',
          weight: 3.5,
          opacity: 0.8,
          interactive: true
        }).addTo(routeLayer)
        bindLegTooltip(seg, prev, cur, cross)
      } else {
        pieces.forEach((p, pi) => {
          const seg = L.polyline(p.pts, {
            color: ROAD_COLORS[p.kind] || '#B75973',
            weight: 4,
            opacity: p.kind === '高速/快速' ? 0.92 : 0.85,
            interactive: true
          }).addTo(routeLayer)
          if (pi === 0) bindLegTooltip(seg, prev, cur, cross)
        })
      }
      continue
    }

    // —— 默认按天着色(单天实线 / 跨天虚线;非路面方式无路网时用虚线)
    const mode = cur.dest.mode || 'car'
    const dashed = cross || (!haveGeo(cur) && !isRoadMode(mode))
    const color = cross ? '#7a4455' : SEG_COLORS[prev.di % SEG_COLORS.length]
    const drawPts = haveGeo(cur) ? toDrawPts(geoOf(cur)) : [pts[i - 1], pts[i]]
    const seg = L.polyline(drawPts, {
      color,
      weight: cross ? 2.5 : dashed && !cross ? 3 : 4,
      opacity: cross ? 0.55 : dashed ? 0.7 : 0.85,
      dashArray: dashed ? '5 8' : null,
      interactive: true
    }).addTo(routeLayer)
    bindLegTooltip(seg, prev, cur, cross)
  }
  if (pts.length === 1) {
    const p = items[0].dest
    map.setView([p.lat, p.lng], 14)
  } else if (pts.length > 1) {
    map.fitBounds(L.latLngBounds(pts).pad(0.25), { padding: [44, 44] })
  }
}

function addMarker(L, { di, day, dest }) {
  const [c1, c2] = PASTEL_GRADS[di % PASTEL_GRADS.length]
  const popup = L.popup({ maxWidth: 260, offset: [0, -6] }).setContent(
    `<div class="rt-pop">
       <div class="rt-pop-title">D${dayIndex(props.plan.start_date, day.date)} · ${escapeHtml(dest.place)}</div>
       <div class="rt-pop-sub">${escapeHtml(fmtDay(day.date))}${dest.time ? ' · ' + escapeHtml(dest.time) : ''}</div>
       ${dest.note ? `<div class="rt-pop-note">${escapeHtml(dest.note)}</div>` : ''}
       <a class="rt-pop-link" target="_blank" rel="noopener" href="${escapeHtml(navUrl(dest.place, dest._wgs || dest, scope.value))}">打开导航 ↗</a>
     </div>`
  )
  L.marker([dest.lat, dest.lng], {
    icon: L.divIcon({
      className: 'rt-dot-wrap',
      html: `<span class="rt-dot" style="background:linear-gradient(135deg,${c1},${c2});color:#8a2b45">D${di + 1}</span>`
    }),
    iconSize: [26, 26],
    iconAnchor: [13, 26]
  })
    .addTo(routeLayer)
    .bindPopup(popup)
}
const geoMissing = ref(0)

watch(
  () => props.plan?.id,
  () => {
    // 切换计划后回到列表视图,避免地图与旧数据竞态
    if (map) {
      map.remove()
      map = null
      routeLayer = null
      geoMissing.value = 0
    }
    extras.clear()
    legNote.value = ''
    autoRun.value = false
    mapDay.value = 0
    mapStyle.value = 'day'
    view.value = 'list'
  }
)

// 进入计划后数据就绪即自动优先计算路段时长
watch(
  () => totalDest.value,
  (n) => {
    if (n > 1) scheduleAutoDurations()
  }
)

onBeforeUnmount(() => {
  if (map) map.remove()
  map = null
  clearTimeout(autoTimer)
  clearTimeout(noteTimer)
  for (const k of Object.keys(titleTimers)) clearTimeout(titleTimers[k])
})

// 深链 ?view=map:挂载后直接进入地图(等布局稳定再初始化 Leaflet)
onMounted(() => {
  if (view.value === 'map') nextTick(() => enterMap())
})

/* ---------------- 添加 / 校正 目的地 ---------------- */
const showAdd = ref(false)
const savingDest = ref(false)
const presence = usePresenceStore()
watch(showAdd, (v) => presence.setEditing(v ? 'route' : null))

/* 日期整理(手动修复错位的日期) */
const showTidy = ref(false)
const allDays = computed(() =>
  store.rowsOf(props.plan.id, 'days').slice().sort((a, b) => a.date.localeCompare(b.date))
)
function inRange(date) {
  return date >= props.plan.start_date && date <= props.plan.end_date
}
async function tidyAlign() {
  const n = await store.remapDayDates(props.plan)
  toast(n ? `已把前 ${n} 天按顺序对齐到行程日期` : '没有可对齐的内容')
}
async function onSetDayDate(day, e) {
  const v = e.target.value
  if (!v) return
  const ok = await store.setDayDate(props.plan.id, day.id, v)
  if (!ok) toast('该日期已存在安排,请先处理冲突', 'error')
}
function onDeleteDay(day) {
  store.deleteDayRow(props.plan.id, day.id)
}
const destEdit = ref(null) // {day, dest} | null(null=新增)
const destForm = reactive({ date: '', geo: null, time: '', note: '', minutes: '', mode: 'car', refNo: '', price: '' })

function openAdd(date) {
  destEdit.value = null
  destForm.date = date || days.value[0]?.date || props.plan.start_date
  destForm.geo = null
  destForm.time = ''
  destForm.note = ''
  destForm.minutes = ''
  destForm.mode = defaultLegMode(props.plan)
  destForm.refNo = ''
  destForm.price = ''
  showAdd.value = true
}

/** 校正某地点的精确定位(复用弹窗,保存即更新) */
function openDestEdit(day, dest) {
  destEdit.value = { day, dest }
  destForm.date = day.date
  destForm.geo =
    typeof dest.lat === 'number' && typeof dest.lng === 'number'
      ? { name: dest.place, label: dest.place, lat: dest.lat, lng: dest.lng }
      : { name: dest.place, lat: null, lng: null }
  destForm.time = dest.time || ''
  destForm.note = dest.note || ''
  destForm.minutes = legMinutes(dest) || ''
  destForm.mode = dest.mode || 'car'
  destForm.refNo = dest.ref_no || ''
  destForm.price = dest.price ? String(dest.price) : ''
  showAdd.value = true
}

function chooseFirstFreeDay() {
  const free = days.value.find((d) => !(d.destinations || []).length)
  openAdd(free?.date)
}

async function saveDest() {
  const place = destForm.geo?.name?.trim()
  if (!place || !destForm.date || savingDest.value) return
  savingDest.value = true
  try {
    // 时长只写入当前方式的字段,其余清空,避免换方式后残留旧值
    const minKey = legModeMeta(destForm.mode).minKey || 'leg_min'
    const patch = {
      place,
      time: destForm.time || '',
      note: destForm.note.trim(),
      mode: destForm.mode,
      drive_min: null,
      transit_min: null,
      walk_min: null,
      leg_min: null,
      [minKey]: destForm.minutes ? Number(destForm.minutes) : null,
      // 城际交通票务(高铁/飞机/大巴):路线段上也记一份,便于排期时看到
      ref_no: isIntercity(destForm.mode) ? destForm.refNo.trim() : '',
      price: isIntercity(destForm.mode) && destForm.price !== '' ? Number(destForm.price) : null,
      lat: destForm.geo.lat ?? null,
      lng: destForm.geo.lng ?? null
    }
    if (destEdit.value) {
      // 校正模式:直接更新该地点(含坐标)
      await store.updateDestinationFields(props.plan.id, destEdit.value.day.date, destEdit.value.dest.id, patch)
      destEdit.value = null
      showAdd.value = false
      return
    }
    // 新增:先落库地点与坐标(自动算时长会基于确认过的坐标,不再猜)
    const destId = uid('x')
    await store.addDestination(props.plan.id, destForm.date, { id: destId, ...patch })
    showAdd.value = false
    const item = flattenDests().find((it) => it.dest.id === destId)
    if (item && props.canEdit) autoCalcLeg(item.day, item.dest)
  } finally {
    savingDest.value = false
  }
}

async function onTitleChange(day, e) {
  await store.updateDayTitle(props.plan.id, day.date, e.target.value)
}

/* 每日主题:输入即存(防抖)+ 失焦/回车立即落库,避免手机端 change 不触发导致丢存 */
const titleDraft = reactive({})
const titleTimers = {}
function onTitleInput(day, e) {
  titleDraft[day.date] = e.target.value
  clearTimeout(titleTimers[day.date])
  titleTimers[day.date] = setTimeout(() => saveTitle(day.date), 700)
}
function flushTitle(day) {
  if (titleTimers[day.date]) {
    clearTimeout(titleTimers[day.date])
    delete titleTimers[day.date]
  }
  if (titleDraft[day.date] !== undefined) saveTitle(day.date)
}
async function saveTitle(date) {
  const v = titleDraft[date]
  if (v === undefined) return
  await store.updateDayTitle(props.plan.id, date, v)
  if (titleDraft[date] === v) delete titleDraft[date]
}

async function onRemoveDest(day, d) {
  // 同时清掉挂在该目的地下的建议评论
  for (const c of commentsOf(props.plan.id, day.date, d.id)) {
    if (c.status !== 'done') store.removeComment(props.plan.id, c.id)
  }
  await store.removeDestination(props.plan.id, day.date, d.id)
}

const segDates = computed(() =>
  days.value.length ? days.value.map((d) => d.date) : eachDayISO(props.plan.start_date, props.plan.end_date)
)
const segLabel = (date, i) => `第${i + 1}天 · ${fmtDay(date, false)}`

/* ---------------- 建议评论(采纳闭环) ---------------- */
const comments = computed(() => store.rowsOf(props.plan.id, 'comments'))
const openFor = ref(null) // 'date|destId'
const draft = reactive({})

const commentsOf = (planId, date, destId) =>
  comments.value.filter((c) => c.day_date === date && c.dest_id === destId).sort((a, b) => a.created_at.localeCompare(b.created_at))

function toggleComments(date, destId) {
  const key = `${date}|${destId}`
  openFor.value = openFor.value === key ? null : key
  draft[key] = ''
}

/* @成员:插入与高亮 */
const mentionFor = ref(null) // 'date|destId'
function toggleMention(date, destId) {
  const key = `${date}|${destId}`
  mentionFor.value = mentionFor.value === key ? null : key
}
function insertMention(date, destId, name) {
  const key = `${date}|${destId}`
  draft[key] = `${draft[key] || ''}@${name} `
  mentionFor.value = null
}
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** 把评论文本按 @成员 切成片段,便于高亮 */
function segments(text) {
  const names = participants.value.map((p) => p.name).filter(Boolean)
  if (!names.length) return [{ t: text }]
  const re = new RegExp(`(@(?:${names.map(escapeRe).join('|')}))`, 'g')
  const out = []
  let last = 0
  let m
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ t: text.slice(last, m.index) })
    out.push({ t: m[1], mention: true })
    last = m.index + m[1].length
  }
  if (last < text.length) out.push({ t: text.slice(last) })
  return out.length ? out : [{ t: text }]
}

async function postComment(date, destId) {
  const key = `${date}|${destId}`
  const text = (draft[key] || '').trim()
  if (!text) return
  await store.addComment(props.plan.id, {
    day_date: date,
    dest_id: destId,
    text,
    author: { id: auth.user?.id, name: auth.user?.name }
  })
  draft[key] = ''
}

const me = () => auth.user || {}

function ago(iso) {
  if (!iso) return ''
  const diff = Math.round((Date.now() - new Date(iso).getTime()) / 86400000)
  if (diff <= 0) return '今天'
  if (diff === 1) return '昨天'
  if (diff < 30) return `${diff} 天前`
  return fmtDay(iso.slice(0, 10), false)
}

/* 状态样式映射 */
const statusMeta = {
  open: { tone: 'amber', text: '待采纳', icon: 'fa-lightbulb' },
  accepted: { tone: 'brand', text: '已采纳 · 待落实', icon: 'fa-circle-check' },
  done: { tone: 'success', text: '已落实 · 闭环', icon: 'fa-circle-check' }
}

function canRemoveComment(c) {
  return (
    props.canEdit &&
    (c.status === 'open' || c.status === 'accepted') &&
    (c.author?.id === me().id || c.author?.name === me().name)
  )
}

/* ---------------- 天气(按日,取当天首个有坐标的地点) ---------------- */
const wx = reactive({}) // date -> {min,max,code} | 'pending'
const wxTried = reactive({}) // date -> true(已尝试,避免反复失败重试)
let wxScanner = null

function firstCoordOf(day) {
  return (day.destinations || []).find((d) => typeof d.lat === 'number' && typeof d.lng === 'number')
}

async function ensureWeather(dateISO, force = false) {
  if (wx[dateISO] && !force) return
  if (!force && wxTried[dateISO]) return
  wxTried[dateISO] = true
  wx[dateISO] = 'pending'
  const day = days.value.find((d) => d.date === dateISO)
  let spot = day && firstCoordOf(day)
  if (day && !spot) {
    const first = day.destinations?.[0]
    if (first) {
      const c = await geocodePlace(first.place, { hint: props.plan.start_city, scope: scope.value })
      if (c && props.canEdit) {
        await store.updateDestinationFields(props.plan.id, dateISO, first.id, { lat: c.lat, lng: c.lng })
        spot = { ...first, ...c }
      } else if (c) {
        spot = { ...first, ...c } // 围观者仅本次会话定位,不落库
      }
    }
  }
  // Open-Meteo 免费源只提供未来约两周的预报:超出范围直接提示,不再请求
  const daysAhead = Math.round((parseISO(dateISO) - new Date()) / 86400000)
  if (daysAhead > 15) {
    wx[dateISO] = 'range'
    return
  }
  const data = spot ? await fetchDailyWeather(spot.lat, spot.lng, dateISO) : null
  wx[dateISO] = data || null
}

/** 内容就绪后逐个日期排队拉取(约 0.4s/日,避免触发限流) */
/* ---------------- Plan B 雨天/备选预案 ---------------- */
const planBShow = ref(false)
const planBDay = ref(null)
const planBText = ref('')

/** 天气码是否属雨雪/雷雨等"需要预案"类型 */
function rainOf(w) {
  if (!w || typeof w === 'string') return false
  const c = Number(w.code)
  return c >= 51 && c <= 99
}

function openPlanB(day) {
  planBDay.value = day
  planBText.value = day.plan_b || ''
  planBShow.value = true
}

async function savePlanB() {
  if (!planBDay.value) return
  await store.updateDayPlanB(props.plan.id, planBDay.value.date, planBText.value.trim())
  planBShow.value = false
}

function scheduleWeatherScan() {
  if (wxScanner) clearTimeout(wxScanner)
  wxScanner = setTimeout(async () => {
    for (const day of days.value) {
      if (day.destinations?.length) await ensureWeather(day.date)
      await new Promise((r) => setTimeout(r, 350))
    }
  }, 500)
}

watch(
  () => props.plan?.id,
  () => {
    for (const k of Object.keys(wx)) delete wx[k]
    for (const k of Object.keys(wxTried)) delete wxTried[k]
  }
)

watch(
  () => days.value.filter((d) => (d.destinations || []).length).length,
  (n) => n > 0 && scheduleWeatherScan(),
  { immediate: true }
)
</script>

<template>
  <section>
    <div class="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="title-1 flex flex-wrap items-center gap-3">
          <i class="fa-solid fa-route text-[19px] text-primary" aria-hidden="true"></i>
          路线规划
          <InfoHint
            align="left"
            text="逐日排程 + 地图。每段可选 自驾/公交/步行 并自动算路程;选定的酒店会作为当天行程的起点/终点。"
          />
          <span v-if="totalDest" class="chip chip-brand">{{ totalDest }} 个地点</span>
          <span v-if="autoRun" class="chip chip-amber">
            <i class="fa-solid fa-circle-notch" style="animation: spin 0.9s linear infinite" aria-hidden="true"></i>
            自动算时长中…
          </span>
          <span v-if="presence.editors('route').length" class="chip chip-amber" :title="presence.editors('route').map((e) => e.name).join('、')">
            <span class="dot"></span>{{ presence.editors('route').map((e) => e.name).join('、') }} 正在编辑
          </span>
        </h2>
        <p class="muted mt-1">每日行程一目了然,打开地图查看整条路线</p>
        <p v-if="legNote" class="mt-1 text-[12.5px] font-medium text-primary">{{ legNote }}</p>
      </div>
      <div class="flex items-center gap-2">
        <!-- 列表 / 地图 切换 -->
        <div class="card flex gap-1 !rounded-pill !p-1">
          <button
            class="flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[13px] font-semibold transition-all duration-250 ease-out active:scale-95"
            :class="view === 'list' ? 'bg-primary text-white shadow-md' : 'text-muted hover:text-primary'"
            @click="leaveMap()"
          >
            <i class="fa-solid fa-list-ul" aria-hidden="true"></i>列表
          </button>
          <button
            class="flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[13px] font-semibold transition-all duration-250 ease-out active:scale-95"
            :class="view === 'map' ? 'bg-primary text-white shadow-md' : 'text-muted hover:text-primary'"
            @click="enterMap()"
          >
            <i class="fa-solid fa-map" aria-hidden="true"></i>地图
          </button>
        </div>
        <BaseButton v-if="canEdit" variant="ghost" icon="fa-calendar-days" @click="showTidy = true">日期整理</BaseButton>
        <BaseButton v-if="canEdit" icon="fa-plus" @click="chooseFirstFreeDay()">添加地点</BaseButton>
      </div>
    </div>

    <!-- ============ 地图视图 ============ -->
    <div v-if="view === 'map'" class="fade-up">
      <div class="card relative overflow-hidden !rounded-card">
        <!-- 路书切换:整体 / 按天 -->
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line/70 px-4 py-3">
          <div class="no-scrollbar -mx-1 flex items-center gap-2 overflow-x-auto px-1">
            <button
              class="chip shrink-0 cursor-pointer whitespace-nowrap transition-all duration-150 active:scale-95"
              :class="mapDay === 0 ? 'chip-brand' : 'chip-plain'"
              @click="setMapDay(0)"
            >整体行程</button>
            <button
              v-for="d in days"
              :key="d.id || d.date"
              class="chip shrink-0 cursor-pointer whitespace-nowrap transition-all duration-150 active:scale-95"
              :class="mapDay === dayIndex(plan.start_date, d.date) ? 'chip-brand' : 'chip-plain'"
              @click="setMapDay(dayIndex(plan.start_date, d.date))"
            >Day {{ dayIndex(plan.start_date, d.date) }}</button>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="chip chip-plain !text-[11px]">
              <i class="fa-solid fa-route mr-1 text-primary/70" aria-hidden="true"></i>
              {{ mapTotals.realKm !== null ? mapTotals.realKm + ' km' : `约 ${mapTotals.estKm} km` }}
              <template v-if="mapTotals.realKm !== null && mapTotals.minutes"> · </template>
              <template v-if="mapTotals.minutes"><i class="fa-regular fa-clock mr-1 text-amber" aria-hidden="true"></i>{{ fmtHours(mapTotals.minutes) }}</template>
            </span>
            <!-- 着色方式:按天 / 按路网类型 -->
            <span class="card flex gap-0.5 !rounded-pill !p-0.5">
              <button
                class="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-all duration-200 active:scale-95"
                :class="mapStyle === 'day' ? 'bg-primary text-white' : 'text-muted hover:text-primary'"
                @click="setMapStyle('day')"
              >按天</button>
              <button
                class="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-all duration-200 active:scale-95"
                :class="mapStyle === 'roads' ? 'bg-primary text-white' : 'text-muted hover:text-primary'"
                title="路段按 高速/国道/省道… 分段着色"
                @click="setMapStyle('roads')"
              >按路网</button>
            </span>
            <!-- 底图:自动(按坐标)/ 高德 / 国际 OSM -->
            <span class="card flex gap-0.5 !rounded-pill !p-0.5" title="海外行程请用「国际」;高德瓦片不含境外图">
              <button
                class="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-all duration-200 active:scale-95"
                :class="basemapPref === 'auto' ? 'bg-primary text-white' : 'text-muted hover:text-primary'"
                @click="setBasemap('auto')"
              >自动</button>
              <button
                class="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-all duration-200 active:scale-95"
                :class="basemapPref === 'amap' ? 'bg-primary text-white' : 'text-muted hover:text-primary'"
                @click="setBasemap('amap')"
              >高德</button>
              <button
                class="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-all duration-200 active:scale-95"
                :class="basemapPref === 'osm' ? 'bg-primary text-white' : 'text-muted hover:text-primary'"
                @click="setBasemap('osm')"
              >国际</button>
            </span>
            <InfoHint
              align="right"
              text="按天:每天一种颜色;按路网:按 高速/国道/省道 等类型分段着色。底图「自动」会根据坐标是否在境内选择,海外行程请用「国际」。"
            />
          </div>
        </div>
        <!-- 高度自适应:小屏按视口比例,避免半屏被地图占掉 -->
        <div ref="mapEl" class="h-[min(46vh,440px)] w-full sm:h-[500px]" style="min-height: 300px"></div>
        <span v-if="geoMissing" class="chip chip-amber absolute left-4 top-4 z-[500] shadow-sm">
          <i class="fa-solid fa-magnifying-glass-location" aria-hidden="true"></i>
          正在定位 {{ geoMissing }} 个地点…
        </span>
        <span v-if="mapStatus" class="chip chip-amber absolute left-4 top-12 z-[500] shadow-sm">
          <i class="fa-solid fa-map" aria-hidden="true"></i>{{ mapStatus }}
        </span>
        <div class="absolute bottom-3 left-4 z-[500] flex gap-2 rounded-[12px] bg-surface/85 px-3 py-2 backdrop-blur">
          <template v-if="mapStyle === 'roads' && presentKinds.length">
            <span class="text-[11px] font-semibold text-muted">路网</span>
            <span v-for="k in presentKinds" :key="k" class="flex items-center gap-1 text-[11px] text-ink-soft">
              <i class="fa-solid fa-circle text-[8px]" :style="{ color: ROAD_COLORS[k] || '#B75973' }" aria-hidden="true"></i>{{ k }}
            </span>
          </template>
          <template v-else>
            <span class="text-[11px] font-semibold text-muted">图例</span>
            <span v-for="(d, di) in days" :key="d.id || d.date" class="flex items-center gap-1 text-[11px] text-ink-soft">
              <i class="fa-solid fa-circle text-[8px]" :style="{ color: PASTEL_GRADS[di % PASTEL_GRADS.length][0] }" aria-hidden="true"></i>
              D{{ di + 1 }}
            </span>
            <span class="flex items-center gap-1 text-[11px] text-ink-soft">
              <span class="inline-block h-0 w-4 border-t-2 border-dashed border-[#7a4455]"></span>跨天路段
            </span>
          </template>
        </div>
      </div>
      <p class="muted mt-3 text-center text-[12px]">
        路段按真实路网绘制(云端经高德驾车规划,本地演示为直线兜底);当前底图:{{ activeBasemap === 'amap' ? '高德(国内)' : 'OSM / CARTO(国际)' }}
      </p>
    </div>

    <!-- ============ 列表视图(时间轴) ============ -->
    <div v-else class="space-y-10">
      <div v-if="days.length">
        <div v-for="(day, i) in days" :key="day.id || day.date" class="fade-up relative pl-11" style="animation: fade-up 0.35s ease-out both">
          <span
            class="absolute left-0 top-1.5 z-10 flex items-center justify-center rounded-full text-[10px] font-bold text-white ring-4"
            :class="i === 0 ? 'bg-primary' : 'bg-primary-deep/70'"
            :style="{ width: '26px', height: '26px', boxShadow: '0 4px 12px rgb(183 89 115 / 0.4)' }"
          >
            D{{ dayIndex(plan.start_date, day.date) }}
          </span>
          <span v-if="i < days.length - 1" class="absolute bottom-[-34px] left-[13px] top-11 w-px bg-primary/15"></span>

          <article class="card p-0">
            <header class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 pb-4 pt-5 sm:px-6">
              <span class="text-[13px] font-semibold text-ink">{{ fmtDay(day.date) }}</span>
              <input
                v-if="canEdit"
                :value="titleDraft[day.date] ?? day.title"
                class="inline-title"
                :placeholder="`第${dayIndex(plan.start_date, day.date)}天 · 给今天起个主题`"
                @input="onTitleInput(day, $event)"
                @blur="flushTitle(day)"
                @keyup.enter="flushTitle(day)"
              />
              <span v-else class="flex-1 truncate text-[14.5px] font-semibold text-ink-soft">{{ day.title || `第${dayIndex(plan.start_date, day.date)}天` }}</span>
              <span v-if="day.destinations?.length" class="ml-auto muted text-[12px]">{{ day.destinations.length }} 站</span>
              <button
                class="chip shrink-0 cursor-pointer !text-[11px]"
                :class="day.plan_b ? 'chip-success' : 'chip-plain'"
                :title="day.plan_b ? '查看/编辑 Plan B 预案' : '设置雨天/备选预案(Plan B)'"
                @click="openPlanB(day)"
              >
                <i class="fa-solid fa-flag mr-1" aria-hidden="true"></i>
                {{ day.plan_b ? '预案已备' : 'Plan B' }}
              </button>
              <!-- 雨天自动提示:预报有雨且还没备方案 -->
              <button
                v-if="canEdit && !day.plan_b && rainOf(wx[day.date])"
                class="chip chip-amber shrink-0 cursor-pointer !text-[11px]"
                @click="openPlanB(day)"
              >
                <span class="dot"></span>当日可能有雨,建议备好 Plan B
              </button>
              <!-- 当日天气(首个地点所在地) -->
              <button
                v-if="day.destinations?.length"
                class="chip chip-plain transition-all duration-200 hover:!bg-amber/20"
                title="天气为目的地所在位置预报,点击刷新"
                @click="ensureWeather(day.date, true)"
              >
                <template v-if="wx[day.date] && typeof wx[day.date] === 'object'">
                  <i :class="`fa-solid ${wxMeta(wx[day.date].code).icon} text-amber`" aria-hidden="true"></i>
                  {{ wxTempText(wx[day.date]) }}
                  <span class="muted !text-[11px]">{{ wxMeta(wx[day.date].code).label }}</span>
                </template>
                <template v-else-if="wx[day.date] === 'pending'">
                  <i class="fa-solid fa-circle-notch" style="animation: spin 0.9s linear infinite" aria-hidden="true"></i>
                  <span class="muted !text-[11px]">天气</span>
                </template>
                <template v-else-if="wx[day.date] === 'range'">
                  <i class="fa-solid fa-calendar-xmark text-muted" aria-hidden="true"></i>
                  <span class="muted !text-[11px]">出发前 16 天出预报</span>
                </template>
                <template v-else>
                  <i class="fa-solid fa-cloud" aria-hidden="true"></i>
                  <span class="muted !text-[11px]">暂无预报</span>
                </template>
              </button>
            </header>

            <!-- 当天备忘 -->
            <div class="px-4 pb-3 sm:px-6">
              <input
                v-if="canEdit"
                :value="day.memo"
                class="inline-title w-full !text-[12.5px]"
                placeholder="当天备忘(如:带雨伞 / 换现金 / 加满油)"
                @change="(e) => store.updateDayMemo(plan.id, day.date, e.target.value)"
                @blur="(e) => store.updateDayMemo(plan.id, day.date, e.target.value)"
              />
              <p v-else-if="day.memo" class="muted text-[12.5px]">备忘:{{ day.memo }}</p>
            </div>

            <!-- Plan B 预案展示 -->
            <div
              v-if="day.plan_b"
              class="mx-5 mt-3 flex items-start gap-2.5 rounded-[12px] border border-amber/40 bg-amber/10 px-4 py-2.5 text-[12.5px] leading-relaxed text-ink-soft"
            >
              <i class="fa-solid fa-flag mt-0.5 text-amber" aria-hidden="true"></i>
              <div class="min-w-0">
                <b class="text-[11.5px] uppercase tracking-wider text-amber">Plan B 预案</b>
                <p class="mt-0.5">{{ day.plan_b }}</p>
              </div>
            </div>

            <div v-if="day.destinations?.length" class="divide-y divide-line/60">
              <div v-for="(d, di) in day.destinations" :key="d.id">
                <div class="grid grid-cols-[64px_1fr] items-start gap-x-3 px-4 py-3 transition-colors duration-200 sm:grid-cols-[72px_1fr_auto] sm:px-6 hover:bg-surface-2/60">
                  <span class="pt-0.5 text-[12.5px] font-semibold text-primary/80 tabular-nums">
                    {{ d.time || '全天' }}
                  </span>
                  <div class="min-w-0">
                    <p class="flex flex-wrap items-center gap-2 text-[14.5px] font-medium text-ink">
                      <i class="fa-solid fa-location-dot text-[11px] text-primary/60" aria-hidden="true"></i>
                      {{ d.place }}
                      <span v-if="d.stay_role === 'start'" class="chip chip-brand !px-2 !py-0 !text-[10px]">
                        <i class="fa-solid fa-play text-[8px]" aria-hidden="true"></i>起点 · 酒店
                      </span>
                      <span v-else-if="d.stay_role === 'end'" class="chip chip-brand !px-2 !py-0 !text-[10px]">
                        <i class="fa-solid fa-flag-checkered text-[8px]" aria-hidden="true"></i>终点 · 回酒店
                      </span>
                      <span v-else-if="d.stay_link" class="chip chip-plain !px-2 !py-0 !text-[10px]">
                        <i class="fa-solid fa-hotel text-[8px]" aria-hidden="true"></i>已选定
                      </span>
                    </p>
                    <p v-if="d.note" class="mt-0.5 text-[12.5px] leading-relaxed text-muted">{{ d.note }}</p>
                    <!-- 交通方式:自驾 / 公交 / 步行 / 城际(每天第一个行程无需选择) -->
                    <div v-if="canEdit && di > 0" class="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <InfoHint
                        align="left"
                        text="选择从上一站到这里的交通方式;公交会给出地铁/公交/轮渡换乘明细,步行给出距离与时长,城际只估算里程、时长手填。"
                      />
                      <button
                        v-for="m in ROUTE_MODES"
                        :key="m.key"
                        type="button"
                        class="chip !px-2 !py-0.5 !text-[11px] transition-all duration-150 active:scale-95"
                        :class="(d.mode || 'car') === m.key ? 'chip-brand' : 'chip-plain opacity-70'"
                        @click="setMode(day, d, m.key)"
                      >
                        <i :class="`fa-solid ${m.icon}`" aria-hidden="true"></i>{{ m.short || m.label }}
                      </button>
                      <span class="inline-flex items-center gap-1" :title="`${modeMetaOf(d).label}大约多少分钟`">
                        <i :class="`fa-solid ${modeMetaOf(d).icon}`" class="text-[10px] text-primary/50" aria-hidden="true"></i>
                        <input
                          type="number"
                          min="1"
                          class="drive-min-input"
                          :value="minOfDest(d) ?? ''"
                          placeholder="未填"
                          @change="(e) => setMinute(day, d, e)"
                        />
                        <span class="unit-suffix">分</span>
                        <span v-if="minOfDest(d) > 60" class="muted text-[10.5px]">({{ fmtMinute(minOfDest(d)) }})</span>
                      </span>
                      <button
                        class="btn btn-soft btn-sm !px-2.5 !py-0.5 !text-[11px]"
                        title="按所选交通方式自动计算路程与时长"
                        @click="autoCalcLeg(day, d)"
                      >
                        <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i>算路程
                      </button>
                    </div>
                    <!-- 公交详细行程:只展示乘车段与换乘,不展开步行细节 -->
                    <div
                      v-if="d.mode === 'transit' && rideSteps(d).length"
                      class="mt-1.5 space-y-1 rounded-[10px] bg-surface-2/60 px-2.5 py-2"
                    >
                      <p class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-semibold text-primary">
                        <i class="fa-solid fa-route text-[10px]" aria-hidden="true"></i>
                        全程约 {{ fmtMinute(d.transit_min) }}
                        <template v-if="d.distance_km"> · {{ d.distance_km }} km</template>
                        <template v-if="rideSteps(d).length > 1"> · 换乘 {{ rideSteps(d).length - 1 }} 次</template>
                        <template v-if="walkTotal(d)"> · 步行接驳约 {{ walkTotal(d) }} 米</template>
                        <template v-if="d.transit_cost"> · 票价约 ¥{{ d.transit_cost }}</template>
                      </p>
                      <ol class="space-y-1">
                        <li
                          v-for="(s, si) in rideSteps(d)"
                          :key="si"
                          class="flex items-start gap-1.5 text-[11.5px] leading-5 text-ink-soft"
                        >
                          <i :class="`fa-solid ${stepIcon(s)} mt-1 text-[10px] text-primary/70`" aria-hidden="true"></i>
                          <span class="min-w-0">
                            <b class="font-semibold text-ink">{{ s.line }}</b>
                            <template v-if="s.from"> · 「{{ s.from }}」上车</template>
                            <template v-if="s.to"> → 「{{ s.to }}」下车</template>
                            <template v-if="s.via_stops"> · 经 {{ s.via_stops }} 站</template>
                            <template v-if="s.min"> · 约 {{ fmtMinute(s.min) }}</template>
                            <span v-if="si < rideSteps(d).length - 1" class="chip chip-plain ml-1 !px-1.5 !py-0 !text-[10px]">换乘</span>
                          </span>
                        </li>
                      </ol>
                    </div>
                    <p
                      v-else-if="d.mode === 'transit' && d.transit_min"
                      class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-muted"
                    >
                      <i class="fa-solid fa-route text-[10px] text-primary/60" aria-hidden="true"></i>
                      约 {{ fmtMinute(d.transit_min) }}<template v-if="d.distance_km"> · {{ d.distance_km }} km</template>
                      <template v-if="d.leg_from_api && d.leg_seg_count > 0"> · 接口返回 {{ d.leg_seg_count }} 段但未识别为乘车段({{ (d.leg_seg_kinds || []).join(', ') }})</template>
                      <template v-else-if="d.leg_from_api"> · 接口未返回分段(可能高德未开通公交规划或该城市无数据)</template>
                      <template v-else> · 未获取到公交详情({{ legErrorText(d.leg_error) }})</template>
                    </p>
                    <!-- 步行距离与时长 -->
                    <p
                      v-else-if="d.mode === 'walk' && d.walk_min"
                      class="mt-1 flex items-center gap-1.5 text-[11.5px] text-ink-soft"
                    >
                      <i class="fa-solid fa-person-walking text-[10px] text-primary/60" aria-hidden="true"></i>
                      步行全程约 {{ d.distance_km }} km · 约 {{ fmtMinute(d.walk_min) }}
                    </p>
                    <!-- 只读展示(任意交通方式) -->
                    <p v-else-if="!canEdit && minOfDest(d)" class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-muted/80">
                      <span>
                        <i :class="`fa-solid ${modeMetaOf(d).icon} text-[10px]`" aria-hidden="true"></i>
                        {{ modeMetaOf(d).label }}约 {{ fmtMinute(minOfDest(d)) }}
                      </span>
                      <span v-if="d.distance_km">{{ d.distance_km }} km</span>
                    </p>
                    <!-- 城际票务:车次/航班号 + 票价(所有角色可见) -->
                    <p v-if="d.ref_no || d.price" class="mt-1 flex flex-wrap items-center gap-1.5">
                      <span v-if="d.ref_no" class="chip chip-plain !px-2 !py-0 !text-[10.5px]">
                        <i class="fa-solid fa-hashtag mr-1 text-primary/60" aria-hidden="true"></i>{{ d.ref_no }}
                      </span>
                      <span v-if="d.price" class="chip chip-plain !px-2 !py-0 !text-[10.5px]">
                        <i class="fa-solid fa-ticket mr-1 text-primary/60" aria-hidden="true"></i>¥{{ d.price }}
                      </span>
                    </p>
                    <!-- 换手 / 司机安排(仅驾车段;公交/步行/城际无司机) -->
                    <div v-if="di > 0 && isRoadMode(d.mode || 'car')" class="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <i
                        class="fa-solid fa-arrows-rotate text-[10px]"
                        :class="handoverFor(d.id) ? 'text-amber' : 'text-primary/40'"
                        aria-hidden="true"
                      ></i>
                      <template v-if="canEdit && participants.length">
                        <span class="muted text-[11px]">司机(最多 {{ vehicleCount }} 名):</span>
                        <InfoHint
                          align="left"
                          text="可选司机数量取决于车辆数量(在「分账&车辆 → 车辆里程」里登记的车辆数)。"
                        />
                        <button
                          v-for="p in participants"
                          :key="p.id"
                          type="button"
                          class="chip !px-1.5 !py-0.5 transition-all duration-150 active:scale-90"
                          :class="driversOf(d).some((x) => x.id === p.id) ? 'chip-brand' : 'chip-plain opacity-70'"
                          :title="driversOf(d).some((x) => x.id === p.id) ? `取消 ${p.name} 负责此段` : `${p.name} 负责此段`"
                          @click="toggleDriver(day, d, p)"
                        >
                          <Avatar :name="p.name" :size="16" :ring="false" :seed="p.id" :color="p.color" />
                          {{ p.name }}
                        </button>
                        <span v-if="driversOf(d).length" class="chip chip-success !py-0.5 !text-[11px]">
                          <i class="fa-solid fa-check" aria-hidden="true"></i>{{ driversOf(d).map((x) => x.name).join('、') }} 开此段
                        </span>
                      </template>
                      <span v-else-if="driversOf(d).length" class="text-[11.5px] text-muted">
                        <i class="fa-solid fa-user mr-1" aria-hidden="true"></i>司机:{{ driversOf(d).map((x) => x.name).join('、') }}
                      </span>
                      <span
                        v-if="handoverFor(d.id)"
                        class="chip chip-amber !py-0.5 !text-[11px]"
                        title="累计驾驶已超 4 小时,建议换手或休息 15 分钟"
                      >
                        <span class="dot"></span>连续驾驶 ≥4h · 建议换手/休息
                      </span>
                    </div>
                  </div>
                  <div class="col-span-2 flex flex-wrap items-center gap-1 pt-2 sm:col-span-1 sm:pt-0">
                    <template v-if="canEdit">
                      <button class="icon-btn !h-7 !w-7" title="上移" :disabled="di === 0 || d.stay_role" :class="di === 0 || d.stay_role ? 'opacity-30' : ''" @click="moveDest(day, d, -1)">
                        <i class="fa-solid fa-arrow-up text-[11px]" aria-hidden="true"></i>
                      </button>
                      <button class="icon-btn !h-7 !w-7" title="下移" :disabled="di === day.destinations.length - 1 || d.stay_role" :class="di === day.destinations.length - 1 || d.stay_role ? 'opacity-30' : ''" @click="moveDest(day, d, 1)">
                        <i class="fa-solid fa-arrow-down text-[11px]" aria-hidden="true"></i>
                      </button>
                      <button class="icon-btn !h-7 !w-7" title="复制此站" @click="copyDest(day, d)">
                        <i class="fa-solid fa-copy text-[11px]" aria-hidden="true"></i>
                      </button>
                      <div class="relative">
                        <button class="icon-btn !h-7 !w-7" title="移动到其他天" @click="toggleMove(day, d)">
                          <i class="fa-solid fa-right-left text-[11px]" aria-hidden="true"></i>
                        </button>
                        <Transition name="scale-in">
                          <div v-if="moveFor === `${day.date}|${d.id}`" class="card absolute bottom-9 left-0 z-30 max-h-56 w-44 overflow-y-auto p-1.5 shadow-pop">
                            <p class="muted px-2 py-1 text-[11px]">移动到…</p>
                            <button
                              v-for="(dt, dti) in segDates"
                              :key="dt"
                              :disabled="dt === day.date"
                              class="flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-surface-2 disabled:opacity-40"
                              @click="doMove(day, d, dt)"
                            >
                              第{{ dti + 1 }}天 · {{ fmtDay(dt, false) }}
                            </button>
                          </div>
                        </Transition>
                      </div>
                    </template>
                    <button v-if="canEdit" class="icon-btn !h-7 !w-7" title="校正精确定位" @click="openDestEdit(day, d)">
                      <i class="fa-solid fa-location-crosshairs text-[11px]" aria-hidden="true"></i>
                    </button>
                    <button
                      class="btn btn-ghost btn-sm !px-2.5"
                      @click="toggleComments(day.date, d.id)"
                      :class="openFor === `${day.date}|${d.id}` ? '!text-primary !border-primary/50' : ''"
                    >
                      <i class="fa-regular fa-message text-[11px]" aria-hidden="true"></i>
                      建议{{ commentsOf(plan.id, day.date, d.id).length ? ` ${commentsOf(plan.id, day.date, d.id).length}` : '' }}
                    </button>
                    <a class="btn btn-ghost btn-sm !px-2.5" :href="navUrl(d.place, d, scope)" target="_blank" rel="noopener" title="打开导航">
                      <i class="fa-solid fa-location-arrow text-[11px]" aria-hidden="true"></i>导航
                    </a>
                    <button v-if="canEdit" class="icon-btn icon-btn-danger" :title="`移除 ${d.place}`" @click="onRemoveDest(day, d)">
                      <i class="fa-solid fa-xmark" aria-hidden="true"></i>
                    </button>
                  </div>
                </div>

                <!-- 建议评论面板 -->
                <Transition name="fade">
                  <div v-if="openFor === `${day.date}|${d.id}`" class="border-t border-line/60 bg-surface-2/40 px-6 py-4">
                    <div v-if="commentsOf(plan.id, day.date, d.id).length" class="space-y-3">
                      <div v-for="c in commentsOf(plan.id, day.date, d.id)" :key="c.id" class="card flex gap-3 p-4" :class="c.status === 'done' ? 'opacity-70' : ''">
                        <Avatar :name="c.author?.name" :size="30" :color="memberOf(plan, c.author)?.color" :seed="c.author?.id || c.author?.name" />
                        <div class="min-w-0 flex-1">
                          <div class="mb-1 flex flex-wrap items-center gap-2">
                            <span class="text-[12.5px] font-semibold text-ink">{{ c.author?.name }}</span>
                            <span class="muted text-[11px]">{{ ago(c.created_at) }}</span>
                            <BaseTag :tone="statusMeta[c.status].tone" :icon="statusMeta[c.status].icon" class="!px-2 !text-[11px]">
                              {{ statusMeta[c.status].text }}
                              <template v-if="c.status === 'accepted' || c.status === 'done'">
                                · {{ c.accepted_by?.name }}
                              </template>
                            </BaseTag>
                          </div>
                          <p class="text-[13.5px] leading-relaxed text-ink-soft">
                            <template v-for="(seg, si) in segments(c.text)" :key="si">
                              <span v-if="seg.mention" class="font-semibold text-primary">{{ seg.t }}</span>
                              <template v-else>{{ seg.t }}</template>
                            </template>
                          </p>
                          <div class="mt-2 flex flex-wrap items-center gap-2 text-[11.5px]">
                            <template v-if="c.status === 'done'">
                              <span class="muted">{{ c.accepted_at ? `采纳于 ${ago(c.accepted_at)}` : '' }}{{ c.done_at ? ` · 落实于 ${ago(c.done_at)}` : '' }}</span>
                            </template>
                            <!-- 参与者可按状态推进闭环 -->
                            <template v-else-if="canEdit">
                              <button
                                v-if="c.status === 'open'"
                                class="chip chip-brand cursor-pointer transition-all duration-200 active:scale-95"
                                @click="store.adoptComment(plan.id, c.id, { id: auth.user?.id, name: auth.user?.name })"
                              >
                                <i class="fa-solid fa-check" aria-hidden="true"></i>采纳这条建议
                              </button>
                              <button
                                v-if="c.status === 'accepted'"
                                class="chip chip-success cursor-pointer transition-all duration-200 active:scale-95"
                                @click="store.completeComment(plan.id, c.id)"
                              >
                                <i class="fa-solid fa-check-double" aria-hidden="true"></i>已落实,闭环
                              </button>
                              <button
                                v-if="c.status === 'accepted'"
                                class="chip chip-plain cursor-pointer transition-all duration-200 active:scale-95"
                                @click="store.reopenComment(plan.id, c.id)"
                              >
                                重新打开
                              </button>
                              <button
                                v-if="canRemoveComment(c)"
                                class="icon-btn icon-btn-danger !h-7 !w-7 ml-1"
                                title="删除这条建议"
                                @click="store.removeComment(plan.id, c.id)"
                              >
                                <i class="fa-solid fa-trash-can text-[11px]" aria-hidden="true"></i>
                              </button>
                            </template>
                          </div>
                        </div>
                      </div>
                    </div>
                    <p v-else-if="!canEdit" class="muted text-[12.5px] italic">还没有人提建议</p>
                    <!-- 发表建议(围观者隐藏) -->
                    <div v-if="canEdit" class="relative mt-3 flex gap-2">
                      <input
                        v-model="draft[`${day.date}|${d.id}`]"
                        class="field flex-1 !py-2 text-[13px]"
                        placeholder="给这个地点提个建议,可 @ 队友…"
                        maxlength="120"
                        @keyup.enter="postComment(day.date, d.id)"
                      />
                      <BaseButton variant="ghost" size="sm" icon="fa-at" title="提醒某位队友" @click="toggleMention(day.date, d.id)" />
                      <BaseButton size="sm" :disabled="!(draft[`${day.date}|${d.id}`] || '').trim()" @click="postComment(day.date, d.id)">
                        提交
                      </BaseButton>
                      <Transition name="scale-in">
                        <div v-if="mentionFor === `${day.date}|${d.id}`" class="card absolute bottom-12 right-0 z-30 w-52 p-2 shadow-pop">
                          <p class="muted px-2 py-1 text-[11px]">@ 提醒谁</p>
                          <button
                            v-for="p in participants"
                            :key="p.id"
                            class="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left text-[13px] hover:bg-surface-2"
                            @click="insertMention(day.date, d.id, p.name)"
                          >
                            <Avatar :name="p.name" :size="20" :ring="false" :color="p.color" :seed="p.id" />{{ p.name }}
                          </button>
                        </div>
                      </Transition>
                    </div>
                  </div>
                </Transition>
              </div>
            </div>

            <p v-else class="px-6 py-5 text-[13px] italic text-muted">
              这一天还没有安排 ——
              <button v-if="canEdit" class="font-semibold text-primary not-italic hover:underline" @click="openAdd(day.date)">
                点击添加第一个目的地
              </button>
            </p>

            <footer v-if="canEdit && day.destinations?.length" class="px-4 pb-4 sm:px-6">
              <button
                class="w-full rounded-[12px] border border-dashed border-line py-2 text-[12.5px] font-semibold text-muted transition-all duration-200 ease-out hover:border-primary/40 hover:text-primary active:scale-[0.98]"
                @click="openAdd(day.date)"
              >
                <i class="fa-solid fa-plus mr-1.5 text-[11px]" aria-hidden="true"></i>添加目的地
              </button>
            </footer>
          </article>
        </div>
      </div>
    </div>

    <EmptyState
      v-if="view === 'list' && !days.length"
      icon="fa-map"
      title="路线还没开始规划"
      desc="先选一天,把想去的打卡点按顺序排进时间轴"
    >
      <BaseButton v-if="canEdit" icon="fa-plus" @click="openAdd()">添加第一个地点</BaseButton>
    </EmptyState>

    <!-- 新增目的地弹窗 -->
    <BaseModal v-model="showAdd" :title="destEdit ? '校正地点位置' : '添加目的地'" :max-width="'480px'">
      <div class="space-y-5">
        <div>
          <label class="flabel">安排在哪一天</label>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="(date, i) in segDates"
              :key="date"
              type="button"
              class="chip transition-all duration-200 ease-out active:scale-95"
              :class="destForm.date === date ? 'chip-brand' : 'chip-plain hover:!bg-primary/10'"
              @click="destForm.date = date"
            >
              {{ segLabel(date, i) }}
            </button>
          </div>
        </div>
        <div>
          <label class="flabel">地点名称 * 请在候选中确认精确定位</label>
          <GeoPlacePicker v-model="destForm.geo" :hint="plan.start_city" :scope="scope" placeholder="输入并选择准确地点,如:屯溪老街停车场" />
        </div>
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="flabel">时间(可选)</label>
            <input v-model="destForm.time" type="time" class="field" />
          </div>
          <div class="flex items-end pb-1 text-[12px] text-muted">
            <i class="fa-solid fa-lightbulb mr-1.5 text-amber" aria-hidden="true"></i>
            到达大致时刻,留空显示「全天」
          </div>
        </div>
        <div>
          <label class="flabel">备注</label>
          <textarea v-model="destForm.note" class="field" rows="3" placeholder="停车建议 / 门票提醒 / 同伴任务…"></textarea>
        </div>
        <div>
          <label class="flabel">到这里的交通方式</label>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="m in ROUTE_MODES"
              :key="m.key"
              type="button"
              class="chip cursor-pointer !px-3.5 !py-2 transition-all duration-200 ease-out active:scale-95"
              :class="destForm.mode === m.key ? 'chip-brand' : 'chip-plain'"
              @click="destForm.mode = m.key"
            >
              <i :class="`fa-solid ${m.icon}`" aria-hidden="true"></i>{{ m.label }}
            </button>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="flabel">路段用时(距上一站,分钟)</label>
            <input v-model.number="destForm.minutes" type="number" min="1" class="field" placeholder="例如 80" />
          </div>
          <div class="flex items-end pb-1 text-[12px] leading-5 text-muted">
            <i :class="`fa-solid ${legModeMeta(destForm.mode).icon} mr-1.5 mt-0.5 text-amber`" aria-hidden="true"></i>
            {{ legModeMeta(destForm.mode).label }}从上一个地点到这里的时间;留空则稍后自动计算
          </div>
        </div>
        <!-- 城际交通票务:车次/航班号 + 票价 -->
        <div v-if="isIntercity(destForm.mode)" class="grid grid-cols-2 gap-4">
          <div>
            <label class="flabel">车次 / 航班号(可选)</label>
            <input v-model="destForm.refNo" class="field" placeholder="G7123 / MU5103" maxlength="20" />
          </div>
          <div>
            <label class="flabel">票价(可选)</label>
            <input v-model.number="destForm.price" type="number" min="0" class="field" placeholder="例如 553" />
          </div>
        </div>
      </div>
      <template #footer>
        <BaseButton variant="ghost" @click="showAdd = false">取消</BaseButton>
        <BaseButton icon="fa-check" :disabled="!(destForm.geo?.name || '').trim()" :loading="savingDest" @click="saveDest">
          {{ destEdit ? '保存校正' : '加入行程' }}
        </BaseButton>
      </template>
    </BaseModal>

    <!-- Plan B 预案编辑 -->
    <BaseModal v-model="planBShow" title="Plan B 预案" :max-width="'460px'">
      <p class="muted -mt-1 mb-3 text-[12.5px]">
        {{ planBDay ? fmtDay(planBDay.date) : '' }} · 适合雨天、堵车或临时调整时启用
      </p>
      <textarea
        v-model="planBText"
        class="field"
        rows="4"
        placeholder="例如:若下雨则改游徽州古城(室内为主),晚餐改订老街第二家徽菜馆"
      ></textarea>
      <template #footer>
        <BaseButton
          variant="ghost"
          @click="store.updateDayPlanB(plan.id, planBDay?.date, ''); planBShow = false"
        >
          清除预案
        </BaseButton>
        <BaseButton variant="ghost" @click="planBShow = false">取消</BaseButton>
        <BaseButton icon="fa-flag" :disabled="!planBText.trim()" @click="savePlanB">保存预案</BaseButton>
      </template>
    </BaseModal>

    <!-- 日期整理(手动修复错位日期) -->
    <BaseModal v-model="showTidy" title="日期整理" :max-width="'540px'">
      <p class="muted -mt-1 mb-3 text-[12.5px] leading-relaxed">
        行程日期:{{ plan.start_date }} ~ {{ plan.end_date }}。若改过日期导致安排错位,可点「按顺序对齐」把现有各天依次对到行程日期,或逐条改日期/删除。
      </p>
      <BaseButton class="mb-3" variant="soft" icon="fa-wand-magic-sparkles" @click="tidyAlign">
        按顺序对齐到行程日期
      </BaseButton>
      <div class="max-h-[50vh] space-y-1.5 overflow-y-auto">
        <div
          v-for="(d, i) in allDays"
          :key="d.id"
          class="flex flex-wrap items-center gap-2 rounded-[10px] bg-surface-2/60 px-3 py-2"
        >
          <span class="w-5 shrink-0 text-center text-[12px] text-muted">{{ i + 1 }}</span>
          <input
            type="date"
            :value="d.date"
            class="field !w-auto !px-2 !py-1 text-[12px]"
            @change="onSetDayDate(d, $event)"
          />
          <span
            class="chip shrink-0 !px-2 !py-0 !text-[10.5px]"
            :class="inRange(d.date) ? 'chip-plain' : 'chip-rose'"
          >
            <template v-if="inRange(d.date)">范围内 · {{ (d.destinations || []).length }} 地点</template>
            <template v-else>超出范围 · {{ (d.destinations || []).length }} 地点</template>
          </span>
          <span v-if="d.title" class="muted min-w-0 flex-1 truncate text-[11.5px]">{{ d.title }}</span>
          <button class="icon-btn icon-btn-danger !h-7 !w-7 shrink-0" title="删除该天" @click="onDeleteDay(d)">
            <i class="fa-solid fa-trash-can text-[11px]" aria-hidden="true"></i>
          </button>
        </div>
        <p v-if="!allDays.length" class="muted py-4 text-center text-[12.5px]">暂无日期行</p>
      </div>
      <template #footer>
        <BaseButton variant="ghost" @click="showTidy = false">完成</BaseButton>
      </template>
    </BaseModal>
  </section>
</template>

<style scoped>
.inline-title {
  flex: 1;
  min-width: 120px;
  background: transparent;
  border: 1px dashed transparent;
  border-radius: 8px;
  padding: 3px 8px;
  font-size: 14.5px;
  font-weight: 600;
  color: rgb(var(--c-ink));
  outline: none;
  transition: border-color 0.2s ease-out;
}
.inline-title:hover { border-color: rgb(var(--c-line)); }
.inline-title:focus { border-color: rgb(var(--c-primary) / 0.5); }
.drive-min-input {
  width: 3.4rem;
  background: transparent;
  border: 1px dashed transparent;
  border-radius: 8px;
  padding: 1px 4px 1px 8px;
  font-size: 12px;
  color: rgb(var(--c-ink-soft));
  outline: none;
  text-align: right;
  transition: border-color 0.2s ease-out, width 0.2s ease-out;
}
.drive-min-input::placeholder { color: rgb(var(--c-muted)); opacity: 0.7; }
.drive-min-input:hover { border-color: rgb(var(--c-line)); }
.drive-min-input:focus { border-color: rgb(var(--c-primary) / 0.5); width: 4rem; }
.unit-suffix {
  min-width: 12px;
  font-size: 11px;
  color: rgb(var(--c-muted));
}
</style>

<style>
/* Leaflet 弹窗与标记样式(全局,因挂载在 .leaflet-popup 内) */
.rt-pop-title { font-weight: 700; font-size: 14px; color: #8a2b45; }
.rt-pop-sub { font-size: 12px; color: #a2727e; margin-top: 2px; }
.rt-pop-note { font-size: 12px; margin-top: 6px; line-height: 1.5; color: #7b5a64; }
.rt-pop-link { display: inline-block; margin-top: 8px; font-size: 12px; font-weight: 700; color: #b75973; }
.rt-dot-wrap { background: transparent; border: none; }
.rt-dot {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 800;
  box-shadow: 0 2px 8px rgba(183, 89, 115, 0.45), 0 0 0 3px #fff;
}
.leaflet-container { font-family: inherit; }
.leaflet-popup-content-wrapper { border-radius: 14px; box-shadow: 0 8px 30px rgba(80, 40, 55, 0.16); }
</style>
