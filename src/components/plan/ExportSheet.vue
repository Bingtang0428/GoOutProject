<script setup>
// ============================================================
// 导出行程单
//  - 另存为 PDF:调起系统打印对话框(浏览器「另存为 PDF」)
//  - 下载长图:html2canvas 渲染整张行程单为 PNG
// 内容:计划头 + 每日路线 + 食宿 + 待办 + 大交通 + 分账结算
// ============================================================
import { ref, computed, nextTick } from 'vue'
import { useContentStore } from '@/stores/content'
import { fmtDay, fmtRange, fmtSavedAt, todayISO, relKey } from '@/utils/date'
import { pastelOf } from '@/utils/misc'
import { money as fmtMoney } from '@/utils/money'
import { fmtTransitSteps, fmtMinute } from '@/api/route'
import { legMinutes, legModeLabel } from '@/utils/transport'
import InfoHint from '@/components/ui/InfoHint.vue'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  plan: { type: Object, required: true }
})
const emit = defineEmits(['update:modelValue'])
const content = useContentStore()

const sheetRef = ref(null)
const busy = ref(false)
const notice = ref('')

const days = computed(() =>
  content.rowsOf(props.plan.id, 'days').slice().sort((a, b) => a.date.localeCompare(b.date))
)
const drives = computed(() => content.rowsOf(props.plan.id, 'drive'))
const stays = computed(() => content.rowsOf(props.plan.id, 'stays'))

function stayDays(s) {
  if (Array.isArray(s.days) && s.days.length) return s.days
  return s.day ? [s.day] : []
}
/** 食宿按天分组 + 未安排日期 */
const stayGroups = computed(() => {
  const groups = []
  days.value.forEach((d, i) => {
    const items = stays.value.filter((s) => stayDays(s).includes(i + 1))
    if (items.length) groups.push({ label: `第 ${i + 1} 天 · ${fmtDay(d.date, false)}`, items })
  })
  const unassigned = stays.value.filter((s) => !stayDays(s).length)
  if (unassigned.length) groups.push({ label: '未安排日期', items: unassigned })
  return groups
})

/** 某天的自驾规划行(可能没有) */
function driveOf(date) {
  return drives.value.find((d) => d.date === date) || null
}

/** 自驾段途经道路摘要,如 “高速/快速 386km(G50沪渝高速)、国道 24km” */
function roadsViaText(lg) {
  const rs = (lg.roads || []).slice(0, 4)
  if (!rs.length) return ''
  return rs
    .map((r) => `${r.kind} ${Math.round(r.km)}km${r.via?.[0] ? `(${r.via[0]})` : ''}`)
    .join('、')
}
const todos = computed(() => content.rowsOf(props.plan.id, 'todos'))

/** 某目的地的「上一站→本站」路程描述(任意交通方式) */
function legText(x) {
  if (x.mode === 'transit' && x.transit_detail?.length) return fmtTransitSteps(x.transit_detail)
  const min = legMinutes(x)
  if (!min && !x.distance_km) return ''
  const parts = []
  if (min) parts.push(`${legModeLabel(x.mode)}约 ${fmtMinute(min)}`)
  if (x.distance_km) parts.push(`${x.distance_km}km`)
  return parts.join(' · ')
}const transits = computed(() => content.rowsOf(props.plan.id, 'transits'))
const reminders = computed(() => content.rowsOf(props.plan.id, 'reminders'))
const bills = computed(() => content.rowsOf(props.plan.id, 'bills'))
const vehicles = computed(() => content.rowsOf(props.plan.id, 'vehicle'))
const fuels = computed(() =>
  content.rowsOf(props.plan.id, 'fuel').slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''))
)

const openTodos = computed(() => todos.value.filter((t) => !t.done))
const upcomingOpen = computed(() => {
  const t = todayISO()
  return transits.value.filter((x) => x.leg_date >= t).sort((a, b) => a.leg_date.localeCompare(b.leg_date))
})

const billSettle = computed(() => {
  const stat = new Map()
  for (const p of props.plan.members || []) stat.set(p.id, { name: p.name, credit: 0, share: 0 })
  for (const b of bills.value) {
    const n = b.involves?.length || 0
    if (!n) continue
    const each = Number(b.amount || 0) / n
    for (const inv of b.involves) {
      const s = stat.get(inv.id)
      if (s) s.share += each
    }
    const payer = stat.get(b.paid_by?.id)
    if (payer) payer.credit += Number(b.amount || 0)
  }
  return [...stat.values()].map((s) => ({ ...s, net: s.credit - s.share }))
})

const totalSpent = computed(() => bills.value.reduce((s, b) => s + Number(b.amount || 0), 0))
const budget = computed(() => Number(props.plan.budget) || 0)

async function downloadPng() {
  busy.value = true
  notice.value = ''
  try {
    const { default: html2canvas } = await import('html2canvas')
    await nextTick()
    const canvas = await html2canvas(sheetRef.value, {
      backgroundColor: '#fff',
      scale: Math.min(2, window.devicePixelRatio || 1),
      useCORS: true,
      allowTaint: false,
      logging: false,
      windowWidth: Math.min(900, document.documentElement.clientWidth || 900)
    })
    const filename = `${props.plan.name || '行程单'}.png`
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (blob) {
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.download = filename
      a.href = url
      a.style.display = 'none'
      document.body.appendChild(a)
      a.click()
      setTimeout(() => {
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
      }, 1500)
    } else {
      // 兜底:新窗口打开图片,长按/右键保存(iOS 更稳)
      const dataUrl = canvas.toDataURL('image/png')
      const win = window.open('', '_blank')
      if (win) {
        win.document.write(
          `<title>${filename}</title><img src="${dataUrl}" style="max-width:100%" alt="行程单" />`
        )
        win.document.close()
      } else {
        const a = document.createElement('a')
        a.download = filename
        a.href = dataUrl
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
      }
      notice.value = '已在新窗口打开长图,长按图片即可保存到相册。'
    }
  } catch (e) {
    notice.value = '长图生成失败(可能因外链图片跨域),可改用「另存为 PDF」。'
    console.warn('[export]', e)
  } finally {
    busy.value = false
  }
}

function doPrint() {
  // 打印时只有 #export-sheet 可见(见 index.css @media print)
  window.print()
}

const grad = computed(() => {
  const [a, b] = pastelOf(props.plan.gradient)
  return `linear-gradient(135deg, ${a}, ${b})`
})
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-mask">
      <div v-if="modelValue" class="modal-mask export-mask fixed inset-0 z-[90] flex items-center justify-center p-3 sm:p-6">
        <Transition name="modal-panel">
          <div class="card flex max-h-[94dvh] w-full max-w-[860px] flex-col overflow-hidden">
            <!-- 顶栏:打印时隐藏 -->
            <header class="no-print flex items-center justify-between gap-3 px-6 py-4">
              <div>
                <h3 class="title-1 text-[18px]">导出行程单</h3>
                <p class="muted text-[12px] mt-0.5">成员人手一份,出发前发群里即可</p>
              </div>
              <div class="flex items-center gap-2">
                <button class="btn btn-ghost btn-sm" @click="emit('update:modelValue', false)">
                  <i class="fa-solid fa-xmark" aria-hidden="true"></i>关闭
                </button>
              </div>
            </header>

            <!-- 行程单本体(打印/长图范围) -->
            <div class="min-h-0 flex-1 overflow-y-auto bg-white p-6 sm:p-8">
              <div id="export-sheet" ref="sheetRef" class="export-sheet mx-auto max-w-[760px] bg-white font-sans text-[#4a3440]" style="print-color-adjust: exact; -webkit-print-color-adjust: exact">
                <div class="export-pad">
                <!-- 抬头 -->
                <div class="rounded-[16px] p-6" :style="{ background: grad }">
                  <p class="text-[12px] font-bold tracking-[0.18em]" style="color:#8a2b45">
                    兔兔同行 · 旅行企划 <span style="opacity:.6">/ TOGETHER TRIP</span>
                  </p>
                  <h1 class="mt-2 text-[24px] font-bold" style="color:#3d2931">{{ plan.name }}</h1>
                  <p class="mt-1 text-[13px]" style="color:#6d4a58">
                    目的地:{{ plan.destination || '待定' }} · {{ fmtRange(plan.start_date, plan.end_date) }}
                  </p>
                  <p v-if="plan.start_city" class="mt-1 text-[12.5px]" style="color:#6d4a58">
                    集合城市:{{ plan.start_city }} · 先集合再出发
                  </p>
                  <p class="mt-2 text-[12.5px]" style="color:#6d4a58">
                    成员:<span v-for="(m, i) in plan.members" :key="m.id">{{ i ? '、' : '' }}{{ m.name }}</span>
                    <span v-if="plan.viewers?.length"> · 围观:{{ plan.viewers.map((v) => v.name).join('、') }}</span>
                  </p>
                </div>

                <!-- 大交通(先到集合点) -->
                <template v-if="upcomingOpen.length">
                  <h2 class="print-h2">一、集合交通</h2>
                  <p class="print-note">大家从不同城市出发,先抵达起点再同行</p>
                  <table class="print-table">
                    <thead>
                      <tr>
                        <th class="w-20">方向</th>
                        <th class="w-14">日期</th>
                        <th>成员</th>
                        <th>行程</th>
                        <th class="w-28">班次/航班</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="t in upcomingOpen" :key="t.id">
                        <td class="w-20">{{ t.direction === 'in' ? '到达' : '离开' }}</td>
                        <td class="w-14">{{ fmtDay(t.leg_date, false) }}</td>
                        <td>{{ t.person?.name }}</td>
                        <td>{{ t.from_city }} → {{ t.to_city }}</td>
                        <td class="w-28">{{ t.ref_no || '' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </template>

                <!-- 每日路线 -->
                <h2 class="print-h2">二、每日路线</h2>
                <div v-for="(d, di) in days" :key="d.date" class="print-day">
                  <p class="print-day-title">
                    第 {{ di + 1 }} 天 · {{ fmtDay(d.date, true) }}
                    <template v-if="d.title">—— {{ d.title }}</template>
                  </p>
                  <div v-if="d.destinations?.length" class="print-dest-list">
                    <div v-for="x in d.destinations" :key="x.id" class="print-dest-row">
                      <span class="print-dest-time">{{ x.time || '全天' }}</span>
                      <span class="print-dest-place">
                        {{ x.place }}
                        <span v-if="x.stay_role === 'start'" class="print-tag">起点·酒店</span>
                        <span v-else-if="x.stay_role === 'end'" class="print-tag">终点·回酒店</span>
                        <span v-else-if="x.stay_link" class="print-tag">住宿/餐厅</span>
                        <span v-if="legText(x)" class="print-dest-leg">{{ legText(x) }}</span>
                        <span v-if="x.note" class="print-dest-note">{{ x.note }}</span>
                      </span>
                    </div>
                  </div>
                  <p v-else class="text-[12px] italic" style="color:#9a7a86">待安排</p>
                  <!-- 当日交通明细(方式/起终点/时长/里程/过路/票务/途经道路) -->
                  <p v-if="driveOf(d.date)?.legs?.length" class="mt-1.5 space-y-0.5 border-l-2 pl-2" style="border-color:#f3d9e2">
                    <span v-for="(lg, li) in driveOf(d.date).legs" :key="lg.id" class="block text-[11.5px] leading-5" style="color:#6d4a58">
                      <b>{{ legModeLabel(lg.mode) }}{{ li + 1 }}</b>{{ lg.from?.name || '出发地' }} → {{ lg.to?.name }}
                      <template v-if="legMinutes(lg)"> · {{ legMinutes(lg) }} 分钟</template>
                      <template v-if="lg.km"> · {{ lg.km }}km</template>
                      <template v-if="lg.tolls"> · 过路约 ¥{{ lg.tolls }}</template>
                      <template v-if="lg.ref_no"> · {{ lg.ref_no }}</template>
                      <template v-if="lg.price"> · ¥{{ lg.price }}</template>
                      <template v-if="lg.booked"> · 已订</template>
                      <template v-if="roadsViaText(lg)"> · 经 {{ roadsViaText(lg) }}</template>
                    </span>
                  </p>
                </div>

                <!-- 食宿 -->
                <template v-if="stays.length">
                  <h2 class="print-h2">三、食宿安排</h2>
                  <div v-for="grp in stayGroups" :key="grp.label" class="mt-2">
                    <p class="print-day-title">{{ grp.label }}</p>
                    <table class="print-table">
                      <thead>
                        <tr>
                          <th class="w-14">类型</th>
                          <th>名称</th>
                          <th>地址</th>
                          <th class="w-20">价位</th>
                          <th class="w-16">预订</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="s in grp.items" :key="s.id">
                          <td class="w-14">{{ s.type === 'food' ? '餐厅' : '住宿' }}</td>
                          <td>{{ s.name }}</td>
                          <td>{{ s.address }}</td>
                          <td class="w-20">{{ s.price ? (s.type === 'food' ? `人均 ¥${s.price}` : `¥${s.price}/晚`) : '' }}</td>
                          <td class="w-16">{{ s.booked ? '已订' : '待订' }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </template>

                <!-- 待办 -->
                <template v-if="openTodos.length">
                  <h2 class="print-h2">四、出发前待办({{ openTodos.length }} 项)</h2>
                  <p class="text-[13px] leading-6" style="color:#3d2931">
                    <span v-for="(t, i) in openTodos" :key="t.id" class="inline-block">
                      <template v-if="i"> ; </template>{{ t.title }}<template v-if="t.due">({{ t.due === todayISO() ? '今天' : fmtDay(t.due, false) }}截止)</template>
                    </span>
                  </p>
                </template>

                <!-- 车辆里程 -->
                <template v-if="fuels.length">
                  <h2 class="print-h2">五、车辆与里程</h2>
                  <table class="print-table">
                    <tbody>
                      <tr v-if="vehicles[0]">
                        <td>车辆</td>
                        <td>{{ vehicles[0].name || '—' }}</td>
                        <td>车牌</td>
                        <td>{{ vehicles[0].plate || '—' }}</td>
                        <td>{{ fuels.length }} 次加油</td>
                      </tr>
                      <tr v-for="f in fuels" :key="f.id">
                        <td>{{ fmtDay(f.date, false) }}</td>
                        <td>{{ f.odometer ? '里程 ' + f.odometer + ' km' : '—' }}</td>
                        <td>{{ f.liters ? f.liters + ' L' : '—' }}</td>
                        <td>{{ fmtMoney(f.amount) }}</td>
                        <td>{{ f.note || '' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </template>

                <!-- 分账 -->
                <template v-if="bills.length">
                  <h2 class="print-h2">六、分账概览(共 {{ bills.length }} 笔)</h2>
                  <table class="print-table">
                    <tbody>
                      <tr>
                        <td>总支出</td>
                        <td>{{ fmtMoney(totalSpent) }}</td>
                        <td>预算</td>
                        <td>{{ budget ? fmtMoney(budget) : '未设' }}</td>
                        <td>{{ budget ? (totalSpent > budget ? '超支 ' + fmtMoney(totalSpent - budget) : '余 ' + fmtMoney(budget - totalSpent)) : '' }}</td>
                      </tr>
                      <tr v-for="s in billSettle" :key="s.name">
                        <td>{{ s.name }}</td>
                        <td>垫付 {{ fmtMoney(s.credit) }}</td>
                        <td>应摊 {{ fmtMoney(s.share) }}</td>
                        <td :colspan="2">
                          {{ s.net > 0.005 ? '应收 ' + fmtMoney(s.net) : s.net < -0.005 ? '应补 ' + fmtMoney(-s.net) : '两清' }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </template>

                <p class="print-footer">兔兔同行 · 雨林通往雪景,你向往的旅行 ♪　{{ todayISO() }} 导出</p>
                </div>
              </div>
            </div>

            <!-- 底部操作:打印时隐藏 -->
            <footer class="no-print flex flex-wrap items-center justify-between gap-3 border-t border-line/70 px-6 py-4">
              <p v-if="notice" class="muted text-[12px]">{{ notice }}</p>
              <p v-else class="muted text-[12px]">共 {{ days.length }} 天 · {{ stays.filter((s) => s.type !== 'food').length }} 住宿安排 · {{ openTodos.length }} 项待办</p>
              <div class="flex items-center gap-2">
                <button class="btn btn-ghost" @click="doPrint">
                  <i class="fa-solid fa-file-pdf" aria-hidden="true"></i>另存为 PDF
                </button>
                <button class="btn btn-primary" :disabled="busy" @click="downloadPng">
                  <i v-if="busy" class="fa-solid fa-circle-notch" style="animation: spin 0.8s linear infinite" aria-hidden="true"></i>
                  <i v-else class="fa-solid fa-image" aria-hidden="true"></i>
                  下载长图
                </button>
                <InfoHint
                  align="right"
                  text="另存为 PDF=调起打印后选择「另存为 PDF」;下载长图=把整张行程单导出为一张 PNG 图片。"
                />
              </div>
            </footer>
          </div>
        </Transition>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 供导出的打印/长图样式 */
.export-pad { padding: 12px 16px; } /* 屏幕预览时内衬,避免内容贴边 */
@media print {
  .export-pad { padding: 8mm 10mm !important; } /* 纸张上四周留白,页面不拥挤 */
  .print-h2 { margin-top: 9mm; }
}
/* 每日路线:每条地点独立成行,时间/地点/路程/备注层次清晰 */
.print-dest-list { margin: 4px 0 2px; }
.print-dest-row {
  display: flex;
  gap: 10px;
  padding: 4px 0;
  border-bottom: 1px dashed #f3e3ea;
}
.print-dest-row:last-child { border-bottom: none; }
.print-dest-time {
  flex: none;
  width: 54px;
  font-size: 12px;
  font-weight: 700;
  color: #b75973;
}
.print-dest-place { flex: 1; font-size: 13px; color: #3d2931; line-height: 1.55; }
.print-tag {
  margin-left: 6px;
  border-radius: 999px;
  background: #fdf4f8;
  padding: 0 7px;
  font-size: 10.5px;
  color: #b75973;
}
.print-dest-leg { display: block; margin-top: 2px; font-size: 11px; color: #9a7a86; }
.print-dest-note { display: block; margin-top: 1px; font-size: 11.5px; color: #7c5a66; }
.print-h2 {
  margin-top: 26px;
  margin-bottom: 6px;
  font-size: 15px;
  font-weight: 700;
  color: #b75973;
  border-bottom: 2px solid #f3d9e2;
  padding-bottom: 6px;
  letter-spacing: 0.02em;
}
.print-note { font-size: 11.5px; color: #9a7a86; margin-bottom: 6px; }
.print-day { margin-top: 12px; }
.print-day-title { font-size: 13.5px; font-weight: 700; color: #3d2931; margin-bottom: 4px; }
.print-dest { font-size: 13px; color: #4a3440; }
.print-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.print-table td {
  border: 1px solid #f0dbe4;
  padding: 6px 8px;
  vertical-align: top;
}
.print-table thead th {
  border: 1px solid #f0dbe4;
  padding: 6px 8px;
  text-align: left;
  background: #fdf4f8;
  font-weight: 700;
  color: #b75973;
}
/* 无表头的表格:沿用「首行高亮」样式 */
.print-table:not(:has(thead)) tbody tr:first-child td { background: #fdf4f8; font-weight: 700; color: #b75973; }
.print-footer {
  margin-top: 30px;
  text-align: center;
  font-size: 11px;
  color: #b99aa6;
}
</style>
