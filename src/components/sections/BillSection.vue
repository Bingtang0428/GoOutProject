<script setup>
// ============================================================
// 分账(与 食宿/行程 联动)
//  - 每笔记录「谁付的钱 + 涉及分摊的人」,按人聚合收支
//  - 记账时可选关联已有住宿(stays)或路线地点(dest),自动带上名称
//  - 下方按人分开展示:垫付(应收)/ 应摊(应付)/ 结余,附简易转账建议
// Props: plan / canEdit
// ============================================================
import { ref, computed, reactive, watch } from 'vue'
import { useContentStore } from '@/stores/content'
import { usePlansStore } from '@/stores/plans'
import { usePresenceStore } from '@/stores/presence'
import BaseModal from '@/components/ui/BaseModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseTag from '@/components/ui/BaseTag.vue'
import EmptyState from '@/components/ui/EmptyState.vue'
import Avatar from '@/components/ui/Avatar.vue'
import BudgetPanel from './BudgetPanel.vue'
import VehiclePanel from './VehiclePanel.vue'
import InfoHint from '@/components/ui/InfoHint.vue'
import { money } from '@/utils/money'
import { memberOf } from '@/utils/misc'
import { isDrivePlan } from '@/utils/transport'
import { toast } from '@/composables/toast'
import { fmtDay, todayISO, eachDayISO } from '@/utils/date'

const props = defineProps({
  plan: { type: Object, required: true },
  canEdit: { type: Boolean, default: true }
})
const store = useContentStore()
const plansStore = usePlansStore()
const presence = usePresenceStore()
/** 是否已结算归档(锁定,不可再改账单) */
const settled = computed(() => Boolean(props.plan.settled))

async function toggleSettle() {
  await plansStore.updatePlan(props.plan.id, { settled: !settled.value })
  toast(settled.value ? '已解锁,可继续记账' : '已结算归档,账单已锁定')
}

const linkOpen = ref(false) // 「从行程记账」下拉
const mode = ref('ledger') // ledger 记账 | budget 预算看板 | vehicle 车辆里程

/**
 * 子视图:车辆里程只在「自驾计划」或已存在车辆/加油数据时出现。
 * 非自驾计划把油费/里程留给「交通规划」里的路段票务,不再出现空的车模块。
 */
const hasVehicleData = computed(
  () => store.rowsOf(props.plan.id, 'vehicle').length > 0 || store.rowsOf(props.plan.id, 'fuel').length > 0
)
const tabs = computed(() => {
  const list = [
    { key: 'ledger', icon: 'fa-scale-balanced', label: '记账' },
    { key: 'budget', icon: 'fa-wallet', label: '预算看板' }
  ]
  if (isDrivePlan(props.plan) || hasVehicleData.value) {
    list.push({ key: 'vehicle', icon: 'fa-car-side', label: '车辆里程' })
  }
  return list
})

// 计划改成非自驾后,若正停在车辆页则退回记账
watch(
  () => tabs.value.map((t) => t.key).join(','),
  () => {
    if (!tabs.value.some((t) => t.key === mode.value)) mode.value = 'ledger'
  }
)

const bills = computed(() => store.rowsOf(props.plan.id, 'bills').slice().sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')))

// 全体参与分账的人 = 参与者 + 创建者(不重复)
const people = computed(() => {
  const list = [...(props.plan.members || [])]
  if (props.plan.owner_id && !list.some((m) => m.id === props.plan.owner_id)) {
    const owner = [...(props.plan.viewers || []), ...list].find((m) => m.id === props.plan.owner_id)
    if (owner) list.unshift(owner)
  }
  return list
})

const CATS = [
  { key: 'stay', icon: 'fa-hotel', label: '住宿', tone: 'brand' },
  { key: 'food', icon: 'fa-utensils', label: '餐饮', tone: 'amber' },
  { key: 'fuel', icon: 'fa-gas-pump', label: '加油', tone: 'plain' },
  { key: 'ticket', icon: 'fa-ticket', label: '门票', tone: 'brand' },
  { key: 'toll', icon: 'fa-road', label: '过路', tone: 'plain' },
  { key: 'car', icon: 'fa-car-side', label: '租车', tone: 'brand' },
  { key: 'taxi', icon: 'fa-taxi', label: '打车', tone: 'amber' },
  { key: 'souvenir', icon: 'fa-gift', label: '纪念品', tone: 'brand' },
  { key: 'other', icon: 'fa-ellipsis', label: '其他', tone: 'plain' }
]

// 可关联对象:全部住宿 + 全部路线地点(联动数据源)
const linkable = computed(() => {
  const stays = store.rowsOf(props.plan.id, 'stays').map((s) => ({
    type: 'stay',
    id: s.id,
    name: `${s.name}${s.address ? '(' + s.address + ')' : ''}`
  }))
  const dests = []
  for (const d of store.rowsOf(props.plan.id, 'days')) {
    for (const x of d.destinations || []) dests.push({ type: 'dest', id: x.id, name: `${x.place} · ${d.date.slice(5)}` })
  }
  return [...stays, ...dests]
})

/* ---------------- 新增/编辑 ---------------- */
const showForm = ref(false)
watch(showForm, (v) => presence.setEditing(v ? 'bill' : null))
const editingId = ref(null)
const saving = ref(false)
const form = reactive({
  name: '',
  amount: null,
  date: todayISO(),
  spendDates: [], // 实际消费日期(旅行中的哪天/哪几天)
  category: 'other',
  paid_by: null, // {id,name}
  involves: [],
  split: 'equal', // equal 人均 | custom 自定义份额
  shares: {}, // personId -> 权重
  link: null, // {type,id,name}
  note: ''
})

/* 旅行中的可选日期(用于「实际消费日期」多选) */
const plannedDates = computed(() =>
  props.plan.start_date && props.plan.end_date ? eachDayISO(props.plan.start_date, props.plan.end_date) : []
)
function toggleSpendDate(d) {
  const i = form.spendDates.indexOf(d)
  if (i === -1) form.spendDates.push(d)
  else form.spendDates.splice(i, 1)
  form.spendDates.sort()
}

function resetForm() {
  const all = people.value
  Object.assign(form, {
    name: '',
    amount: null,
    date: todayISO(),
    spendDates: [],
    category: 'other',
    paid_by: all[0] ? { id: all[0].id, name: all[0].name } : null,
    involves: all.map((p) => ({ id: p.id, name: p.name })),
    split: 'equal',
    shares: {},
    link: null,
    note: ''
  })
}

function openAdd(preLink) {
  if (settled.value) {
    toast('已结算归档,如需修改请先解锁')
    return
  }
  editingId.value = null
  resetForm()
  if (preLink) {
    form.link = preLink
    form.name = preLink.name
    if (preLink.type === 'stay') form.category = 'stay'
    else if (preLink.name?.includes('餐')) form.category = 'food'
  }
  showForm.value = true
}

function openEdit(b) {
  if (settled.value) {
    toast('已结算归档,如需修改请先解锁')
    return
  }
  editingId.value = b.id
  Object.assign(form, {
    name: b.name,
    amount: b.amount,
    date: b.date || todayISO(),
    spendDates: [...(b.spend_dates || [])],
    category: b.category,
    paid_by: b.paid_by ? { id: b.paid_by.id, name: b.paid_by.name } : null,
    involves: (b.involves || []).map((i) => ({ id: i.id, name: i.name })),
    split: b.split === 'custom' ? 'custom' : b.split === 'none' ? 'none' : 'equal',
    shares: { ...(b.shares || {}) },
    link: b.link || null,
    note: b.note || ''
  })
  showForm.value = true
}

function toggleInvolve(p) {
  const i = form.involves.findIndex((x) => x.id === p.id)
  if (i === -1) form.involves.push({ id: p.id, name: p.name })
  else form.involves.splice(i, 1)
}

function amountValid() {
  const n = Number(form.amount)
  const base = !!(form.name.trim() && Number.isFinite(n) && n > 0)
  if (form.split === 'none') return base
  return base && form.involves.length > 0
}

async function save() {
  if (!amountValid() || saving.value) return
  saving.value = true
  try {
    const payload = {
    name: form.name.trim(),
    amount: Math.round(Number(form.amount) * 100) / 100,
    date: form.date,
    spend_dates: form.spendDates,
    category: form.category,
    paid_by: form.paid_by ? { id: form.paid_by.id, name: form.paid_by.name } : null,
    involves: form.split === 'none' ? [] : form.involves,
    split: form.split,
    shares:
      form.split === 'custom'
        ? form.involves.reduce((acc, p) => {
            const w = Number(form.shares[p.id])
            if (Number.isFinite(w) && w > 0) acc[p.id] = w
            return acc
          }, {})
        : {},
    link: form.link,
    note: form.note.trim()
  }
    if (editingId.value) await store.updateBill(props.plan.id, editingId.value, payload)
    else await store.addBill(props.plan.id, payload)
    toast(editingId.value ? '账单已更新' : '已记一笔')
    showForm.value = false
  } finally {
    saving.value = false
  }
}

/* ---------------- 按人聚合 ---------------- */
const rows = computed(() => bills.value)

/* 分摊方式:equal 人均 / custom 自定义份额(权重,按比例分摊) */
function weightOf(b, pid) {
  const w = b.shares?.[pid]
  const n = Number(w)
  return Number.isFinite(n) && n > 0 ? n : 1
}
function sharesFor(b) {
  const list = b.involves || []
  const n = list.length
  const out = new Map()
  if (b.split === 'none' || !n) return out
  if (b.split !== 'custom') {
    const each = Number(b.amount || 0) / n
    for (const inv of list) out.set(inv.id, each)
    return out
  }
  const total = list.reduce((s, inv) => s + weightOf(b, inv.id), 0) || 1
  for (const inv of list) out.set(inv.id, (Number(b.amount || 0) * weightOf(b, inv.id)) / total)
  return out
}

const settlement = computed(() => {
  const stat = new Map()
  for (const p of people.value) stat.set(p.id, { id: p.id, name: p.name, color: p.color, credit: 0, share: 0, count: 0 })
  for (const b of bills.value) {
    if (b.split === 'none') continue // 不分摊(个人支出)不计入结算
    const shareMap = sharesFor(b)
    for (const inv of b.involves || []) {
      const s = stat.get(inv.id)
      if (!s) continue
      s.share += shareMap.get(inv.id) || 0
      s.count++
    }
    if (b.paid_by) {
      const s = stat.get(b.paid_by.id)
      if (s) s.credit += b.amount
      else stat.set(b.paid_by.id, { id: b.paid_by.id, name: b.paid_by.name, credit: b.amount, share: 0, count: 0 })
    }
  }
  return [...stat.values()].map((s) => ({ ...s, balance: s.credit - s.share }))
})

// 简易转账建议(贪心撮合,金额取整到元)
const transferPlan = computed(() => {
  const owes = settlement.value.filter((s) => s.balance < -0.005).map((s) => ({ ...s, v: Math.round(-s.balance) }))
  const gets = settlement.value.filter((s) => s.balance > 0.005).map((s) => ({ ...s, v: Math.round(s.balance) }))
  const steps = []
  let i = 0
  let j = 0
  while (i < owes.length && j < gets.length) {
    const m = Math.min(owes[i].v, gets[j].v)
    if (m > 0) steps.push({ from: owes[i].name, to: gets[j].name, amount: m })
    owes[i].v -= m
    gets[j].v -= m
    if (owes[i].v <= 0) i++
    if (gets[j].v <= 0) j++
  }
  return steps
})

const totalAmount = computed(() => bills.value.reduce((s, b) => s + Number(b.amount || 0), 0))

/* 转账确认:记录已完成的转账 */
const confirmedTransfers = computed(() =>
  Array.isArray(props.plan.settled_transfers) ? props.plan.settled_transfers : []
)
const tKey = (t) => `${t.from}|${t.to}|${Math.round(Number(t.amount) || 0)}`
const isTransferConfirmed = (t) => confirmedTransfers.value.some((x) => tKey(x) === tKey(t))
async function toggleTransfer(t) {
  if (!props.canEdit) return
  const list = [...confirmedTransfers.value]
  const i = list.findIndex((x) => tKey(x) === tKey(t))
  if (i === -1) list.push({ from: t.from, to: t.to, amount: Math.round(Number(t.amount) || 0), at: new Date().toISOString() })
  else list.splice(i, 1)
  await plansStore.updatePlan(props.plan.id, { settled_transfers: list })
  toast(i === -1 ? '已标记转账完成' : '已取消标记')
}
async function confirmAllTransfers() {
  if (!props.canEdit || !transferPlan.value.length) return
  const list = transferPlan.value.map((t) => ({ from: t.from, to: t.to, amount: Math.round(Number(t.amount) || 0), at: new Date().toISOString() }))
  await plansStore.updatePlan(props.plan.id, { settled_transfers: list })
  toast('已标记全部转账完成')
}

const catOf = (key) => CATS.find((c) => c.key === key) || CATS[CATS.length - 1]

/** 显示名称;若成员已离开计划则取快照 */
const whoName = (ref) => ref?.name || '未指定'

function linkChip(b) {
  if (!b.link) return ''
  const hit = linkable.value.find((l) => l.type === b.link.type && l.id === b.link.id)
  return hit ? hit.name : b.link.name
}
</script>

<template>
  <section>
    <div class="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="title-1 flex flex-wrap items-center gap-3">
          <i class="fa-solid fa-scale-balanced text-[19px] text-primary" aria-hidden="true"></i>
          分账
          <InfoHint
            align="left"
            text="记录每笔钱谁垫付、谁分摊,自动算出每人应收/应补与最省事的转账方案;结算归档后会锁定账单。"
          />
          <span v-if="bills.length" class="chip chip-brand">{{ bills.length }} 笔</span>
          <span v-if="totalAmount" class="chip chip-amber">{{ money(totalAmount) }}</span>
          <span v-if="settled" class="chip chip-success"><i class="fa-solid fa-lock text-[10px]" aria-hidden="true"></i>已结算归档</span>
          <span v-if="presence.editors('bill').length" class="chip chip-amber" :title="presence.editors('bill').map((e) => e.name).join('、')">
            <span class="dot"></span>{{ presence.editors('bill').map((e) => e.name).join('、') }} 正在编辑
          </span>
        </h2>
        <p class="muted mt-1">每笔记录涉及谁、谁垫付,按人自动算清账</p>
      </div>
      <div v-if="mode === 'ledger'" class="flex flex-wrap items-center gap-2">
        <!-- 快捷记账:从食宿/路线一键带过来 -->
        <div v-if="canEdit && !settled" class="relative">
          <BaseButton variant="ghost" icon="fa-link" @click="linkOpen = !linkOpen">从行程记账</BaseButton>
          <Transition name="scale-in">
            <div v-if="linkOpen" class="fixed inset-0 z-[94] bg-black/20 sm:hidden" @click="linkOpen = false"></div>
          </Transition>
          <Transition name="scale-in">
            <div
              v-if="linkOpen"
              class="card fixed inset-x-4 bottom-4 z-[95] max-h-[60vh] overflow-y-auto p-2 shadow-pop sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-11 sm:w-72 sm:max-h-72"
            >
              <button
                v-for="l in linkable"
                :key="l.type + l.id"
                class="flex w-full items-start gap-2 rounded-[10px] px-3 py-2 text-left transition-colors hover:bg-surface-2"
                @click="openAdd(l); linkOpen = false"
              >
                <i
                  class="fa-solid mt-1"
                  :class="l.type === 'stay' ? 'fa-hotel' : 'fa-location-dot'"
                  :style="{ color: l.type === 'stay' ? '#b75973' : '#dfa124' }"
                  aria-hidden="true"
                ></i>
                <span class="min-w-0">
                  <span class="block truncate text-[13px] font-medium text-ink">{{ l.name }}</span>
                  <span class="text-[11px] text-muted">{{ l.type === 'stay' ? '住宿' : '路线地点' }}</span>
                </span>
              </button>
              <p v-if="!linkable.length" class="px-3 py-3 text-center text-[12px] text-muted">还没有住宿或地点可关联</p>
            </div>
          </Transition>
        </div>
        <BaseButton v-if="canEdit && !settled" icon="fa-plus" @click="openAdd(null)">记一笔</BaseButton>
        <BaseButton
          v-if="canEdit"
          :variant="settled ? 'soft' : 'ghost'"
          :icon="settled ? 'fa-lock-open' : 'fa-lock'"
          @click="toggleSettle"
        >
          {{ settled ? '解锁' : '结算归档' }}
        </BaseButton>
      </div>
    </div>

    <!-- 已结算提示 -->
    <div v-if="settled && mode === 'ledger'" class="mb-5 flex items-center gap-2 rounded-[12px] bg-[#16a34a]/10 px-4 py-3 text-[12.5px] font-medium text-[#16a34a]">
      <i class="fa-solid fa-circle-check" aria-hidden="true"></i>
      本行程分账已结算归档,账单已锁定;如需继续记账请点右上角「解锁」。
    </div>

    <!-- 子视图切换:记账 / 预算看板 / 车辆里程(仅自驾计划) -->
    <nav class="card mb-6 flex w-fit gap-1 !rounded-pill !p-1">
      <button
        v-for="t in tabs"
        :key="t.key"
        class="flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[13px] font-semibold transition-all duration-250 ease-out active:scale-95"
        :class="mode === t.key ? 'bg-primary text-white shadow-md' : 'text-muted hover:text-primary'"
        @click="mode = t.key"
      >
        <i :class="`fa-solid ${t.icon}`" aria-hidden="true"></i>{{ t.label }}
      </button>
    </nav>
    <p class="muted -mt-4 mb-5 text-[11.5px]">
      <InfoHint align="left" text="记账=逐笔明细与按人结算;预算看板=总预算与花费分布;车辆里程=油耗与每公里成本。" />
    </p>

    <Transition name="fade-up" mode="out-in">
      <BudgetPanel v-if="mode === 'budget'" :key="'budget'" :plan="plan" />
      <VehiclePanel v-else-if="mode === 'vehicle'" :key="'vehicle'" :plan="plan" :can-edit="canEdit" />
      <div v-else :key="'ledger'">
    <!-- 按人结算卡片(分人展示) -->
    <div v-if="settlement.length" class="mb-8 grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
      <div v-for="s in settlement" :key="s.id" class="card card-lift p-5">
        <div class="mb-3 flex items-center gap-2.5">
          <Avatar :name="s.name" :size="30" :seed="s.id" :color="s.color" />
          <div class="min-w-0">
            <p class="truncate text-[13.5px] font-semibold text-ink">{{ s.name }}</p>
            <p class="text-[11px] text-muted">参与 {{ s.count }} 笔分摊</p>
          </div>
        </div>
        <div class="space-y-1 text-[12.5px]">
          <p class="flex justify-between"><span class="muted">垫付</span><span class="font-semibold text-ink">{{ money(s.credit) }}</span></p>
          <p class="flex justify-between"><span class="muted">应摊</span><span class="font-semibold text-ink">{{ money(s.share) }}</span></p>
        </div>
        <p
          class="mt-3 rounded-[10px] px-3 py-1.5 text-center text-[13px] font-bold"
          :class="s.balance > 0.005 ? 'bg-[#16a34a]/10 text-[#16a34a]' : s.balance < -0.005 ? 'bg-rose/10 text-rose' : 'bg-surface-2 text-muted'"
        >
          {{ s.balance > 0.005 ? '应收 ' + money(s.balance) : s.balance < -0.005 ? '应补 ' + money(-s.balance) : '已两清' }}
        </p>
      </div>
      <Transition v-if="transferPlan.length" name="fade-up">
        <div class="card card-lift col-span-2 p-5 sm:col-span-3 xl:col-span-4">
          <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p class="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
              <i class="fa-solid fa-arrows-rotate text-primary" aria-hidden="true"></i>转账建议(最省事)
              <span class="muted text-[11.5px] font-normal">标记已转账后即为完成</span>
              <InfoHint align="left" text="根据每人的垫付与应摊,自动撮合出笔数最少的转账方案。" />
            </p>
            <BaseButton v-if="canEdit" size="sm" variant="soft" icon="fa-check-double" @click="confirmAllTransfers">全部标记已转</BaseButton>
          </div>
          <div class="flex flex-wrap gap-2">
            <div
              v-for="(t, i) in transferPlan"
              :key="i"
              class="chip !px-3 !py-2 text-[13px]"
              :class="isTransferConfirmed(t) ? 'chip-success' : 'chip-plain'"
            >
              <Avatar :name="t.from" :size="18" :ring="false" :color="memberOf(plan, { name: t.from })?.color" :seed="memberOf(plan, { name: t.from })?.id || t.from" />
              {{ t.from }}
              <i class="fa-solid fa-arrow-right text-[11px] text-primary" aria-hidden="true"></i>
              <Avatar :name="t.to" :size="18" :ring="false" :color="memberOf(plan, { name: t.to })?.color" :seed="memberOf(plan, { name: t.to })?.id || t.to" />
              {{ t.to }}
              <b class="text-primary">{{ money(t.amount) }}</b>
              <button
                v-if="canEdit"
                class="ml-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold transition active:scale-95"
                :class="isTransferConfirmed(t) ? 'bg-white/60 text-[#16a34a]' : 'bg-primary/10 text-primary'"
                :title="isTransferConfirmed(t) ? '取消标记' : '标记为已转账'"
                @click.stop="toggleTransfer(t)"
              >
                <i :class="isTransferConfirmed(t) ? 'fa-solid fa-check' : 'fa-regular fa-circle'" aria-hidden="true"></i>
                {{ isTransferConfirmed(t) ? '已转' : '标记已转' }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </div>

    <!-- 明细列表 -->
    <div v-if="bills.length" class="space-y-3">
      <TransitionGroup name="fade-up-list">
        <article v-for="b in bills" :key="b.id" class="card card-lift flex flex-wrap items-center gap-4 px-6 py-5">
          <span
            class="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-[16px]"
            :class="catOf(b.category).tone === 'amber' ? 'bg-amber/15 text-amber' : 'bg-primary/10 text-primary'"
          >
            <i :class="`fa-solid ${catOf(b.category).icon}`" aria-hidden="true"></i>
          </span>
          <div class="min-w-0 flex-1">
            <p class="flex flex-wrap items-center gap-2">
              <span class="truncate text-[15px] font-semibold text-ink">{{ b.name }}</span>
              <BaseTag :tone="catOf(b.category).tone === 'amber' ? 'amber' : 'brand'" class="!text-[11px]">
                {{ catOf(b.category).label }}
              </BaseTag>
              <BaseTag v-if="b.split === 'custom'" tone="plain" class="!text-[11px]">
                <i class="fa-solid fa-sliders mr-1" aria-hidden="true"></i>自定义份额
              </BaseTag>
              <BaseTag v-else-if="b.split === 'none'" tone="plain" class="!text-[11px]">
                <i class="fa-solid fa-ban mr-1" aria-hidden="true"></i>不分摊
              </BaseTag>
            </p>
            <p class="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted">
              <template v-if="b.paid_by">
                <Avatar :name="whoName(b.paid_by)" :size="18" :ring="false" :color="memberOf(plan, b.paid_by)?.color" :seed="b.paid_by?.id || b.paid_by?.name" />
                <span>{{ whoName(b.paid_by) }} 垫付</span>
              </template>
              <span v-else class="chip chip-plain !px-1.5 !py-0 !text-[11px]">
                <i class="fa-solid fa-user-slash mr-1" aria-hidden="true"></i>未指定付款人
              </span>
              <span class="chip chip-plain !px-1.5 !py-0 !text-[11px]" :title="`付款日期 ${b.date || ''}`">
                <i class="fa-regular fa-calendar mr-1" aria-hidden="true"></i>付款 {{ fmtDay(b.date, false) }}
              </span>
              <span
                v-if="b.spend_dates?.length"
                class="chip chip-brand !px-1.5 !py-0 !text-[11px]"
                :title="'实际消费:' + b.spend_dates.map((d) => fmtDay(d, false)).join('、')"
              >
                <i class="fa-solid fa-location-dot mr-1" aria-hidden="true"></i>消费 {{ b.spend_dates.map((d) => fmtDay(d, false)).join('、') }}
              </span>
              <template v-if="linkChip(b)">
                <i class="fa-solid fa-link text-[10px] text-primary/70" aria-hidden="true"></i>
                <span class="text-primary/80">{{ linkChip(b) }}</span>
              </template>
              <template v-if="b.note">
                <i class="fa-solid fa-quote-left text-[10px]" aria-hidden="true"></i>{{ b.note }}
              </template>
            </p>
          </div>
          <div class="text-right">
            <p class="text-[17px] font-bold text-ink">{{ money(b.amount) }}</p>
            <p class="mt-1 text-[11px] text-muted">
              <template v-for="(p, i) in b.involves" :key="p.id">
                <span v-if="i" class="mx-0.5 text-primary/40">·</span>{{ p.name }}
              </template>
              <span v-if="!b.involves?.length">{{ b.split === 'none' ? '不分摊' : '无人分摊' }}</span>
            </p>
          </div>
          <div v-if="canEdit && !settled" class="flex shrink-0 gap-1">
            <button class="icon-btn" title="编辑这笔账" @click="openEdit(b)">
              <i class="fa-solid fa-pen" aria-hidden="true"></i>
            </button>
            <button class="icon-btn icon-btn-danger" title="删除这笔账" @click="store.removeBill(plan.id, b.id)">
              <i class="fa-solid fa-trash-can" aria-hidden="true"></i>
            </button>
          </div>
        </article>
      </TransitionGroup>
    </div>

    <EmptyState
      v-else
      icon="fa-scale-balanced"
      title="还没有记账"
      desc="酒店、油费、门票都可以记进来,支持关联到食宿和行程地点"
    >
      <BaseButton v-if="canEdit && !settled" icon="fa-plus" @click="openAdd(null)">记第一笔</BaseButton>
    </EmptyState>

      </div>
    </Transition>

    <!-- 记账弹窗 -->
    <BaseModal v-model="showForm" :title="editingId ? '编辑分账' : '记一笔'" :max-width="'520px'">
      <div class="space-y-5">
        <div class="grid grid-cols-3 gap-2">
          <button
            v-for="c in CATS"
            :key="c.key"
            type="button"
            class="flex flex-col items-center gap-1.5 rounded-[12px] border py-3 text-[12px] font-semibold transition-all duration-200 ease-out active:scale-95"
            :class="form.category === c.key ? 'border-primary bg-primary text-white shadow-[0_2px_10px_rgb(183_89_115/0.3)]' : 'border-line text-muted hover:border-primary/40'"
            @click="form.category = c.key"
          >
            <i :class="`fa-solid ${c.icon}`" class="text-[15px]" aria-hidden="true"></i>
            {{ c.label }}
          </button>
        </div>

        <div class="grid grid-cols-[1fr_130px] gap-3">
          <div>
            <label class="flabel">项目名称 *</label>
            <input v-model="form.name" class="field" placeholder="例如:全季酒店 2 晚 / 午餐" maxlength="40" />
          </div>
          <div>
            <label class="flabel">金额 *</label>
            <input v-model.number="form.amount" type="number" min="0" step="0.01" class="field" placeholder="0.00" />
          </div>
        </div>

        <div>
          <label class="flabel">
            付款日期(实际付钱的日期,预定的可能早于行程)
            <InfoHint align="left" text="付款日期=这笔钱实际付出时的日期;预定的酒店/机票可能早于旅行。用于记录资金流水。" />
          </label>
          <input v-model="form.date" type="date" class="field" />
        </div>

        <div v-if="plannedDates.length">
          <label class="flabel">
            实际消费日期(旅行中的哪天/哪几天,可多选)
            <InfoHint align="left" text="这笔钱最终花在旅行中的哪天/哪几天;用于「按日花费」统计,不选则按付款日期统计。" />
          </label>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="(d, i) in plannedDates"
              :key="d"
              type="button"
              class="chip transition-all duration-150 active:scale-95"
              :class="form.spendDates.includes(d) ? 'chip-brand' : 'chip-plain'"
              @click="toggleSpendDate(d)"
            >Day {{ i + 1 }} · {{ fmtDay(d, false) }}</button>
          </div>
          <p v-if="form.spendDates.length > 1" class="muted mt-1 text-[11.5px]">
            <i class="fa-solid fa-circle-info mr-1" aria-hidden="true"></i>已选 {{ form.spendDates.length }} 天,金额将平摊到这几天
          </p>
        </div>

        <div>
          <label class="flabel">谁付的钱(可不选)</label>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="chip transition-all duration-200 ease-out active:scale-95"
              :class="!form.paid_by ? 'chip-brand' : 'chip-plain'"
              @click="form.paid_by = null"
            >
              <i class="fa-solid fa-user-slash text-[11px]" aria-hidden="true"></i>不指定
            </button>
            <button
              v-for="p in people"
              :key="p.id"
              type="button"
              class="chip transition-all duration-200 ease-out active:scale-95"
              :class="form.paid_by?.id === p.id ? 'chip-brand' : 'chip-plain'"
              @click="form.paid_by = { id: p.id, name: p.name }"
            >
              <Avatar :name="p.name" :size="18" :ring="false" :color="p.color" :seed="p.id" />{{ p.name }}
            </button>
          </div>
        </div>

        <div>
          <label class="flabel">分摊方式</label>
          <div class="mb-1.5">
            <InfoHint
              align="left"
              text="人均均摊=金额÷人数;按项目份额=按你填写的比例分摊;不分摊=个人支出,不计入结算。"
            />
          </div>
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="chip flex-1 cursor-pointer !px-3 !py-2.5 text-center transition-all duration-150 active:scale-95"
              :class="form.split === 'equal' ? 'chip-brand' : 'chip-plain'"
              @click="form.split = 'equal'"
            >
              <i class="fa-solid fa-equals mr-1" aria-hidden="true"></i>人均均摊
            </button>
            <button
              type="button"
              class="chip flex-1 cursor-pointer !px-3 !py-2.5 text-center transition-all duration-150 active:scale-95"
              :class="form.split === 'custom' ? 'chip-brand' : 'chip-plain'"
              @click="form.split = 'custom'"
            >
              <i class="fa-solid fa-sliders mr-1" aria-hidden="true"></i>按项目份额
            </button>
            <button
              type="button"
              class="chip flex-1 cursor-pointer !px-3 !py-2.5 text-center transition-all duration-150 active:scale-95"
              :class="form.split === 'none' ? 'chip-brand' : 'chip-plain'"
              @click="form.split = 'none'"
            >
              <i class="fa-solid fa-ban mr-1" aria-hidden="true"></i>不分摊
            </button>
          </div>
        </div>

        <div v-if="form.split !== 'none'">
          <label class="flabel">这笔钱涉及谁(参与分摊)</label>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="p in people"
              :key="p.id"
              type="button"
              class="chip cursor-pointer transition-all duration-200 ease-out active:scale-95"
              :class="form.involves.some((x) => x.id === p.id) ? 'chip-brand' : 'chip-plain opacity-60'"
              @click="toggleInvolve(p)"
            >
              <i v-if="form.involves.some((x) => x.id === p.id)" class="fa-solid fa-check text-[11px]" aria-hidden="true"></i>
              {{ p.name }}
            </button>
          </div>

          <!-- 自定义份额:勾选者每人填权重(按权重比例分摊) -->
          <div v-if="form.split === 'custom'" class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            <label
              v-for="p in form.involves"
              :key="p.id"
              class="flex items-center justify-between gap-2 rounded-[10px] bg-surface-2/70 px-3 py-1.5"
            >
              <span class="truncate text-[12px] text-ink-soft">{{ p.name }}</span>
              <input
                v-model.number="form.shares[p.id]"
                type="number"
                min="0.1"
                step="0.1"
                class="field !w-16 !px-2 !py-1 !text-right text-[12px]"
                placeholder="1"
              />
            </label>
          </div>

          <p class="muted mt-2 text-[11.5px]">
            {{
              form.split === 'custom'
                ? '自定义份额:每人按所填数字比例分摊(留空按 1),例如 2 : 1 表示一人付双份'
                : '人均均摊 = 金额 ÷ 勾选人数'
            }}
          </p>
        </div>

        <div>
          <label class="flabel">关联食宿 / 行程地点(可选)</label>
          <select v-model="form.link" class="field">
            <option :value="null">不关联</option>
            <option v-for="l in linkable" :key="l.type + l.id" :value="l">
              {{ l.type === 'stay' ? '[住] ' : '[点] ' }}{{ l.name }}
            </option>
          </select>
        </div>

        <div>
          <label class="flabel">备注(可选)</label>
          <input v-model="form.note" class="field" placeholder="例如:两间房拼住" maxlength="60" />
        </div>
      </div>
      <template #footer>
        <BaseButton variant="ghost" @click="showForm = false">取消</BaseButton>
        <BaseButton icon="fa-scale-balanced" :disabled="!amountValid()" :loading="saving" @click="save">
          {{ editingId ? '保存' : '记下这笔' }}
        </BaseButton>
      </template>
    </BaseModal>
  </section>
</template>
