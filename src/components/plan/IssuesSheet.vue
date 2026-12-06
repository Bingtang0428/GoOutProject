<script setup>
// ============================================================
// 行程体检 —— 自动冲突与遗漏检测
// ============================================================
import { computed } from 'vue'
import { useContentStore } from '@/stores/content'
import { todayISO, fmtDay, relKey, fmtRange } from '@/utils/date'
import { legMinutes, isDrivePlan } from '@/utils/transport'
import BaseModal from '@/components/ui/BaseModal.vue'

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  plan: { type: Object, required: true }
})
const emit = defineEmits(['update:modelValue'])
const content = useContentStore()

const issues = computed(() => {
  const planId = props.plan.id
  const today = todayISO()
  const rows = {
    days: content.rowsOf(planId, 'days'),
    todos: content.rowsOf(planId, 'todos'),
    reminders: content.rowsOf(planId, 'reminders'),
    bills: content.rowsOf(planId, 'bills'),
    transits: content.rowsOf(planId, 'transits'),
    stays: content.rowsOf(planId, 'stays')
  }
  const out = []
  const push = (tone, icon, text) => out.push({ tone, icon, text })

  const s = props.plan.start_date
  const e = props.plan.end_date

  // 1) 逾期 / 临期任务
  for (const t of rows.todos) {
    if (!t.done && t.due && t.due < today) push('rose', 'fa-circle-exclamation', `任务「${t.title}」已逾期(${fmtDay(t.due, false)})`)
    else if (!t.done && t.due === today) push('amber', 'fa-clock', `任务「${t.title}」今天到期`)
  }
  // 2) 重复提醒(同日同时)
  const seen = new Map()
  for (const r of rows.reminders) {
    const k = `${r.date}|${(r.time || '').slice(0, 5)}`
    if (seen.has(k)) push('rose', 'fa-bell', `提醒「${seen.get(k)}」与「${r.title}」时间重复(${fmtDay(r.date, false)} ${k.split('|')[1] || '全天'})`)
    else seen.set(k, r.title)
  }
  // 3) 账单「实际消费日期」不在行程内(付款日期可早于/晚于行程,不校验)
  for (const b of rows.bills) {
    for (const d of Array.isArray(b.spend_dates) ? b.spend_dates : []) {
      if (d && (d < s || d > e)) {
        push('amber', 'fa-scale-balanced', `账单「${b.name}」的实际消费日期 ${d} 不在行程日期内`)
      }
    }
  }
  // 4) 大交通:离开早于到达 / 日期偏离行程过大
  for (const tr of rows.transits) {
    const other = rows.transits.filter((x) => x.person?.id === tr.person?.id && x.id !== tr.id)
    if (tr.direction === 'out' && other.some((x) => x.direction === 'in' && tr.leg_date <= x.leg_date)) {
      push('amber', 'fa-plane-departure', `${tr.person?.name} 的离开日期(${tr.leg_date})不晚于其到达日期,请核对`)
    }
    if (tr.leg_date && (tr.leg_date < s - 7 || tr.leg_date > e + 7)) {
      push('plain', 'fa-circle-info', `${tr.person?.name} 的大交通日期(${tr.leg_date})偏离行程较远,确认是否早到/晚走`)
    }
  }
  // 5) 大交通与当天行程时间冲突
  const toMin = (t) => {
    if (!t) return null
    const [h, m] = String(t).split(':').map(Number)
    return Number.isFinite(h) ? h * 60 + (m || 0) : null
  }
  const fmtMin = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`
  const dayByDate = new Map(rows.days.map((d) => [d.date, d]))
  for (const tr of rows.transits) {
    const day = dayByDate.get(tr.leg_date)
    if (!day) continue
    const dests = (day.destinations || []).filter((x) => !x.stay_role || x.stay_role === 'end')
    const times = dests.map((x) => toMin(x.time)).filter((n) => n != null)
    if (!times.length) continue
    const t = toMin(tr.time)
    if (t == null) continue
    if (tr.direction === 'in') {
      const first = Math.min(...times)
      if (t > first) {
        push('amber', 'fa-plane-arrival', `${tr.person?.name} ${tr.time} 才到达,但当天首个行程已排在 ${fmtMin(first)},可能赶不上`)
      }
    } else if (tr.direction === 'out') {
      const last = Math.max(...times)
      if (t < last) {
        push('amber', 'fa-plane-departure', `${tr.person?.name} ${tr.time} 就要离开,但当天最后一项行程在 ${fmtMin(last)},可能来不及`)
      }
    }
  }
  // 6) 未来日期还没排内容
  const sorted = rows.days.slice().sort((a, b) => a.date.localeCompare(b.date))
  for (const d of sorted) {
    if (d.date >= today && d.date <= e && !(d.destinations || []).length) {
      push('amber', 'fa-map', `${fmtDay(d.date)} 还没有安排地点`)
    }
  }
  // 7) 相邻地点时间偏紧/倒挂 + 单日在途过长(按出行方式措辞与阈值)
  const drivePlan = isDrivePlan(props.plan)
  for (const d of sorted) {
    const dests = (d.destinations || []).filter((x) => !x.stay_role || x.stay_role === 'end')
    for (let i = 1; i < dests.length; i++) {
      const prev = dests[i - 1]
      const cur = dests[i]
      const pt = toMin(prev.time)
      const ct = toMin(cur.time)
      const dm = Number(legMinutes(cur)) || 0
      if (pt != null && ct != null && dm > 0 && pt + dm > ct) {
        push('amber', 'fa-clock', `${fmtDay(d.date, false)}:「${prev.place}」到「${cur.place}」需约 ${dm} 分钟,但日程只留了 ${ct - pt} 分钟,时间偏紧`)
      }
    }
    const totalTravel = (d.destinations || []).reduce((sum, x) => sum + (Number(legMinutes(x)) || 0), 0)
    const limit = drivePlan ? 360 : 600 // 自驾 6h 换手;公共交通 10h 久坐/久站提醒
    if (totalTravel >= limit) {
      push(
        'amber',
        drivePlan ? 'fa-car-side' : 'fa-clock',
        drivePlan
          ? `${fmtDay(d.date, false)} 驾驶约 ${Math.round((totalTravel / 60) * 10) / 10} 小时,建议拆段或安排换手`
          : `${fmtDay(d.date, false)} 在途约 ${Math.round((totalTravel / 60) * 10) / 10} 小时,注意留出用餐与休息时间`
      )
    }
  }
  // 8) 未开始空行程提示
  if (!rows.days.some((d) => (d.destinations || []).length) && s >= today) {
    push('plain', 'fa-route', '整个行程还没排任何地点,路线里点「添加目的地」开始吧')
  }
  // 7) 已预订数核对
  const bookedStays = rows.stays.filter((x) => x.booked).length
  if (rows.stays.length && bookedStays < rows.stays.length) {
    push('plain', 'fa-hotel', `食宿还有 ${rows.stays.length - bookedStays} 家未标记预订`)
  }

  const toneCls = { rose: 'chip-rose', amber: 'chip-amber', plain: 'chip-plain' }
  return { list: out, toneCls }
})

const summary = computed(() => ({
  severe: issues.value.list.filter((i) => i.tone === 'rose').length,
  warn: issues.value.list.filter((i) => i.tone === 'amber').length
}))
</script>

<template>
  <BaseModal
    :model-value="modelValue"
    title="行程体检"
    :max-width="'520px'"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="muted -mt-1 mb-3 text-[12.5px]">
      {{ fmtRange(plan.start_date, plan.end_date) }}
      <span class="chip ml-2 chip-rose !text-[11px]" v-if="summary.severe"><span class="dot"></span>{{ summary.severe }} 项需处理</span>
      <span class="chip ml-1 chip-amber !text-[11px]" v-if="summary.warn"><span class="dot"></span>{{ summary.warn }} 项建议确认</span>
    </p>

    <div v-if="issues.list.length" class="space-y-2">
      <div
        v-for="(it, i) in issues.list"
        :key="i"
        class="card flex items-start gap-3 !rounded-box px-4 py-3"
      >
        <i
          class="mt-0.5 text-[13px]"
          :class="`fa-solid ${it.icon} ${it.tone === 'rose' ? 'text-rose' : it.tone === 'amber' ? 'text-amber' : 'text-muted'}`"
          aria-hidden="true"
        ></i>
        <p class="flex-1 text-[13px] leading-relaxed text-ink-soft">{{ it.text }}</p>
        <span class="chip" :class="issues.toneCls[it.tone]" v-if="it.tone !== 'plain'">{{ it.tone === 'rose' ? '需处理' : '建议' }}</span>
      </div>
    </div>
    <div v-else class="card flex flex-col items-center gap-2 py-8 text-center">
      <span class="flex h-12 w-12 items-center justify-center rounded-full bg-[#16a34a]/10 text-[#16a34a]">
        <i class="fa-solid fa-circle-check text-[18px]" aria-hidden="true"></i>
      </span>
      <p class="text-[14px] font-semibold text-ink">行程安排很清爽</p>
      <p class="muted text-[12px]">未发现冲突与遗漏,放心出发</p>
    </div>
  </BaseModal>
</template>
