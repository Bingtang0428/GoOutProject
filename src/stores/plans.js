// ============================================================
// 计划集合状态
// 负责 计划(plans)的增删改、成员/权限管理、当前计划记忆。
//
// ★ 权限模型(三个角色):
//   创建者 owner_id —— 唯一可编辑计划元信息/删除/管理权限
//   参与者 members  —— 可编辑计划内容(路线/食宿/待办/攻略/分账/评论)
//   围观者 viewers  —— 只读查看全部内容,界面隐藏所有编辑入口
//
//   - Supabase 模式:同步 public.plans 表(owner_id/members/viewers 三字段)
//   - 演示模式:同步 localStorage;演示计划与本人角色不匹配时,
//     页面会提供「以参与者身份加入」入口(joinAsParticipant)
// ============================================================
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { uid, makeUuid, isUuid, missingColumn } from '@/utils/misc'
import { supabase, isSupabase } from '@/api/supabase'
import * as localDb from '@/api/localDb'
import { useAuthStore } from '@/stores/auth'
import { describeBackendError } from '@/utils/backend'

const CURRENT_KEY = 'tx:current-plan'
const TRASH_KEY = 'tx:trash-plans' // 演示模式:回收站(计划快照,内容仍在各自 key 下)

/** 回收站条目:{ id, name, at, plan } */
function readTrash() {
  return localDb.read(TRASH_KEY) || []
}
function writeTrash(list) {
  localDb.write(TRASH_KEY, list)
}

export const usePlansStore = defineStore('plans', () => {
  const auth = useAuthStore()

  // —— 本地兜底:演示模式会话内缓存
  let localCache = null

  const plans = ref([])
  const currentId = ref(localStorage.getItem(CURRENT_KEY) || null)
  const loaded = ref(false)
  let initPromise = null // 防止并发重复 init 造成实时通道重复订阅
  /** 云端拉取失败信息(演示模式恒为 null);见 utils/backend.js */
  const loadError = ref(null)
  const retrying = ref(false)
  let pollStarted = false // 计划级轮询只启动一次

  const currentPlan = computed(() => plans.value.find((p) => p.id === currentId.value) || null)

  const peopleOf = (plan) => [
    ...(plan?.members || []),
    ...(plan?.viewers || [])
  ]

  /** 应用启动时调用一次:载入计划列表(并发安全) */
  function init() {
    if (loaded.value) return Promise.resolve()
    if (initPromise) return initPromise
    initPromise = doLoad().finally(() => {
      initPromise = null
    })
    return initPromise
  }

  async function doLoad() {
    if (!isSupabase) {
      plans.value = ensureLocal()
      loadError.value = null
    } else {
      await fetchRemotePlans()
      startPolling()
    }
    loaded.value = true
    if (!currentId.value && plans.value.length) currentId.value = plans.value[0].id
  }

  /**
   * 拉取全部计划。
   * ★ 失败时不覆盖已有列表,只记录 loadError —— 界面据此提示「连不上后端」,
   *   而不是把「查询失败」表现成「你没有任何计划」。
   */
  async function fetchRemotePlans() {
    if (!isSupabase) return true
    let data = null
    let error = null
    try {
      const res = await supabase.from('plans').select('*').order('created_at', { ascending: false })
      data = res.data
      error = res.error
    } catch (e) {
      error = e // fetch 层异常(如域名解析失败)也归入同一处理
    }
    if (error) {
      loadError.value = describeBackendError(error)
      console.warn('[plans] 读取计划失败:', loadError.value.detail || error)
      return false
    }
    loadError.value = null
    plans.value = (data || []).map(normalize)
    return true
  }

  function startPolling() {
    if (pollStarted) return
    pollStarted = true
    // 计划级纯轮询(每 60s):失败只更新 loadError,成功后自动清除提示
    window.setInterval(() => {
      if (isSupabase) fetchRemotePlans()
    }, 60000)
  }

  /** 手动重试:清空错误并重新拉取(失败会再次落到 loadError) */
  async function reload() {
    if (retrying.value) return
    retrying.value = true
    try {
      loadError.value = null
      if (!isSupabase) {
        plans.value = ensureLocal()
        return
      }
      await fetchRemotePlans()
      if (!currentId.value && plans.value.length) currentId.value = plans.value[0].id
    } finally {
      retrying.value = false
    }
  }

  /** 兼容旧数据:补齐 owner_id/members/viewers 字段 */
  function normalize(p) {
    if (!p.members || !Array.isArray(p.members)) p.members = []
    if (!p.viewers || !Array.isArray(p.viewers)) p.viewers = []
    if (!p.travel_mode) p.travel_mode = 'drive' // 旧计划一律按自驾处理,行为不变
    if (!p.owner_id) {
      // 旧数据无创建者:以第一位参与者作为创建者
      p.owner_id = p.members[0]?.id || null
    }
    return p
  }

  function ensureLocal() {
    if (!localCache) localCache = localDb.loadPlans().map(normalize)
    return localCache
  }

  function setCurrent(id) {
    currentId.value = id
    localStorage.setItem(CURRENT_KEY, id || '')
  }

  async function applyRemote({ eventType, old, new: row }) {
    normalize(row)
    const idx = plans.value.findIndex((p) => p.id === row.id)
    if (eventType === 'INSERT') {
      if (idx === -1) plans.value.unshift(row)
    } else if (eventType === 'UPDATE') {
      if (idx !== -1) plans.value[idx] = { ...plans.value[idx], ...row }
    } else if (eventType === 'DELETE') {
      plans.value = plans.value.filter((p) => p.id !== old.id)
      if (currentId.value === old.id) setCurrent(plans.value[0]?.id || null)
    }
  }

  // ------------------------------------------------------------
  // 权限计算(按 id 优先,演示模式附名字兜底匹配)
  // ------------------------------------------------------------
  function myRole(plan) {
    const me = auth.user
    if (!me || !plan) return null
    const eq = (m) => m && (m.id === me.id || m.name === me.name)
    // 创建者:owner_id 命中 id;演示种子无该 id 时按该创建者名字匹配
    const ownerName = plan.members?.find((m) => m.id === plan.owner_id)?.name
    if (me.id === plan.owner_id || (ownerName && me.name === ownerName)) return 'owner'
    if (plan.members?.some(eq)) return 'member'
    if (plan.viewers?.some(eq)) return 'viewer'
    return null // 未加入(可申请成为参与者)
  }

  const isManager = (plan) => myRole(plan) === 'owner'
  const canEditContent = (plan) => {
    const r = myRole(plan)
    if (r === 'owner' || r === 'member') return true
    // 管理员可协助维护任何计划的内容
    if (auth.user?.role === 'admin') return true
    // 演示模式:任何成员可编辑(便于体验内置种子计划);云端不再放开,防止越权编辑未加入的计划
    if (!isSupabase && auth.user?.role === 'member') return true
    return false
  }

  // ------------------------------------------------------------
  // 计划 CRUD
  // ------------------------------------------------------------
  async function createPlan(payload) {
    const me = auth.user
    const self = me ? { id: me.id, name: me.name } : { id: uid('m'), name: '我' }
    const members = payload.members?.length
      ? payload.members
      : [self]
    // 创建者必须在参与者名单中
    if (!members.some((m) => m.id === self.id)) members.unshift(self)
    const planId = isSupabase ? makeUuid() : uid()
    const row = {
      id: planId,
      name: payload.name,
      destination: payload.destination || '',
      start_city: payload.start_city || '',
      start_date: payload.start_date,
      end_date: payload.end_date,
      gradient: payload.gradient ?? 0,
      budget: payload.budget ?? null,
      currency: payload.currency || 'CNY',
      travel_mode: payload.travel_mode || 'drive',
      owner_id: self.id,
      members,
      viewers: []
    }
    if (!isSupabase) {
      const list = ensureLocal()
      list.unshift(row)
      localDb.savePlans(list)
      plans.value = list.slice()
    } else {
      // ★ 兼容尚未执行迁移的旧库:缺列(travel_mode 等)时去掉该列重试,
      //   避免「升级前端但没跑 SQL」导致新建计划直接失败。
      let payloadOut = row
      let data = null
      let error = null
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await supabase.from('plans').insert(payloadOut).select().single()
        data = res.data
        error = res.error
        if (!error) break
        const bad = missingColumn(error.message)
        if (bad && Object.prototype.hasOwnProperty.call(payloadOut, bad)) {
          console.warn(`[plans] 数据库缺少列 ${bad},已跳过该字段创建(请执行 schema.sql 迁移)`)
          const next = { ...payloadOut }
          delete next[bad]
          payloadOut = next
          error = null
          continue
        }
        break
      }
      if (error || !data) {
        console.warn('[plans] 创建失败', error?.message)
        throw error || new Error('创建计划失败')
      }
      row.id = data.id // 与订阅事件保持幂等
      if (!data.travel_mode) row.travel_mode = 'drive'
    }
    setCurrent(row.id)
    return row
  }

  async function updatePlan(id, payload) {
    const idx = plans.value.findIndex((p) => p.id === id)
    if (!isSupabase) {
      const list = ensureLocal()
      const target = list.find((p) => p.id === id)
      if (target) Object.assign(target, payload)
      localDb.savePlans(list)
      if (idx !== -1) plans.value[idx] = { ...plans.value[idx], ...payload }
    } else {
      // ★ 乐观更新:界面立即生效;失败回滚
      const before = idx !== -1 ? { ...plans.value[idx] } : null
      if (idx !== -1) plans.value[idx] = { ...plans.value[idx], ...payload }
      // 兼容未升级的数据库:去掉不存在的列后重试(如 settled / settled_transfers / currency)
      let data = payload
      let error = null
      for (let attempt = 0; attempt < 5; attempt++) {
        const res = await supabase.from('plans').update(data).eq('id', id)
        error = res.error
        if (!error) break
        const bad = missingColumn(error.message)
        if (bad && Object.prototype.hasOwnProperty.call(data, bad)) {
          const next = { ...data }
          delete next[bad]
          data = next
          error = null
          continue
        }
        break
      }
      if (error) {
        if (idx !== -1 && before) plans.value[idx] = before
        console.warn('[plans] 更新失败', error.message)
        throw error
      }
      // 计划级变更留痕:记录具体改动字段
      try {
        const me = auth.user
        const parts = []
        for (const k of Object.keys(payload)) {
          const lab = {
            name: '名称', destination: '目的地', start_city: '集合城市', start_date: '出发日期',
            end_date: '返程日期', budget: '预算', gradient: '配色'
          }[k] || k
          const o = before?.[k]
          const n = payload[k]
          const s = (v) => (v === undefined || v === null || v === '' ? '空' : k === 'budget' ? `¥${Number(v)}` : String(v))
          parts.push(o !== undefined && o !== n ? `${lab} ${s(o)} → ${s(n)}` : `${lab}设为${s(n)}`)
        }
        await supabase.from('plan_logs').insert({
          id: makeUuid(),
          plan_id: id,
          actor: me ? { id: me.id, name: me.name } : null,
          action: `更新了计划:${parts.join(',')}`
        })
      } catch {
        /* 忽略日志错误 */
      }
    }
  }

  // 计划内容表(复制计划时一并复制)
  const DUP_MAP = [
    ['days', 'route_days'],
    ['drive', 'drive_days'],
    ['stays', 'stays'],
    ['todos', 'todos'],
    ['guides', 'guides'],
    ['reminders', 'reminders'],
    ['bills', 'bills'],
    ['transits', 'transits'],
    ['vehicle', 'vehicles'],
    ['fuel', 'fuel_logs']
  ]

  /** 复制一份计划(含行程/食宿/待办等规划内容;不含评论与相册) */
  async function duplicatePlan(id) {
    const src = plans.value.find((p) => p.id === id)
    if (!src) return null
    const me = auth.user
    const newId = isSupabase ? makeUuid() : uid()
    const base = {
      name: `${src.name} 副本`,
      destination: src.destination || '',
      start_city: src.start_city || '',
      start_date: src.start_date,
      end_date: src.end_date,
      gradient: src.gradient ?? 0,
      budget: src.budget ?? null,
      currency: src.currency || 'CNY',
      travel_mode: src.travel_mode || 'drive',
      owner_id: me?.id || src.owner_id,
      members: (src.members || []).slice(),
      viewers: (src.viewers || []).slice()
    }
    if (!isSupabase) {
      const row = { ...base, id: newId }
      const list = ensureLocal()
      list.unshift(row)
      localDb.savePlans(list)
      plans.value = list.slice()
      for (const [key] of DUP_MAP) {
        const rows = localDb.loadContent(id, key).map((r) => ({ ...r, id: uid(), plan_id: newId }))
        if (rows.length) localDb.saveContent(newId, key, rows)
      }
      setCurrent(newId)
      return row
    }
    const { data, error } = await supabase.from('plans').insert({ id: newId, ...base }).select().single()
    if (error) {
      console.warn('[plans] 复制失败', error.message)
      throw error
    }
    for (const [, table] of DUP_MAP) {
      const { data: rows } = await supabase.from(table).select('*').eq('plan_id', id)
      if (rows && rows.length) {
        const copies = rows.map((r) => {
          const { id: _id, created_at: _c, updated_at: _u, ...rest } = r
          return { ...rest, id: makeUuid(), plan_id: newId }
        })
        await supabase.from(table).insert(copies)
      }
    }
    plans.value.unshift(normalize(data))
    setCurrent(newId)
    return data
  }

  async function removePlan(id) {    if (!isSupabase) {
      const list = ensureLocal()
      const target = list.find((p) => p.id === id)
      // 演示模式:进回收站(可恢复),内容数据保留在原键上
      if (target) {
        const trashList = readTrash().filter((t) => t.id !== id)
        trashList.push({ id, name: target.name, at: Date.now(), plan: target })
        writeTrash(trashList)
        trash.value = trashList
      }
      const kept = list.filter((p) => p.id !== id)
      localCache = kept
      localDb.savePlans(kept)
      plans.value = kept.slice()
    } else {
      await supabase.from('plans').delete().eq('id', id) // 级联删除全部子表
    }
    if (currentId.value === id) setCurrent(plans.value[0]?.id || null)
  }

  // ------------------------------------------------------------
  // 回收站(仅本地演示模式;远端为硬删除,请谨慎)
  // ------------------------------------------------------------
  const trash = ref(readTrash())

  /** 从回收站恢复一份计划(内容数据仍在原 key,直接归位) */
  async function restorePlan(id) {
    const entry = trash.value.find((t) => t.id === id)
    if (!entry) return
    if (!isSupabase) {
      const list = ensureLocal()
      if (!list.some((p) => p.id === id)) {
        normalize(entry.plan)
        list.unshift(entry.plan)
        localDb.savePlans(list)
        plans.value = list.slice()
      }
      trash.value = trash.value.filter((t) => t.id !== id)
      writeTrash(trash.value)
      setCurrent(id)
    }
  }

  /** 永久删除(同时清掉其内容数据) */
  function purgePlan(id) {
    trash.value = trash.value.filter((t) => t.id !== id)
    writeTrash(trash.value)
    if (!isSupabase) localDb.dropPlan(id)
  }

  function clearTrash() {
    for (const t of trash.value) localDb.dropPlan(t.id)
    trash.value = []
    writeTrash(trash.value)
  }

  // ------------------------------------------------------------
  // 人员 / 权限管理(仅创建者可操作;前台已做入口控制)
  // ------------------------------------------------------------
  function roleLists(plan) {
    return {
      members: [...(plan.members || [])],
      viewers: [...(plan.viewers || [])]
    }
  }

  async function applyRoleChange(planId, lists) {
    await updatePlan(planId, { members: lists.members, viewers: lists.viewers })
    return lists
  }

  /** 邀请某人成为参与者(在围观者中则自动晋升) */
  async function inviteParticipant(planId, nameOrUser) {
    const plan = plans.value.find((p) => p.id === planId)
    const name = typeof nameOrUser === 'string' ? nameOrUser.trim() : nameOrUser?.name
    if (!plan || !name) return
    const lists = roleLists(plan)
    if (lists.members.some((m) => m.name === name)) return
    // 从围观者名单中移除同人(晋升)
    lists.viewers = lists.viewers.filter((v) => v.name !== name)
    lists.members.push(typeof nameOrUser === 'string' ? { id: uid('m'), name } : nameOrUser)
    await applyRoleChange(planId, lists)
  }

  /** 邀请某人成为围观者 */
  async function inviteViewer(planId, nameOrUser) {
    const plan = plans.value.find((p) => p.id === planId)
    const name = typeof nameOrUser === 'string' ? nameOrUser.trim() : nameOrUser?.name
    if (!plan || !name) return
    const lists = roleLists(plan)
    if (lists.viewers.some((v) => v.name === name)) return
    lists.members = lists.members.filter((m) => m.name !== name)
    lists.viewers.push(typeof nameOrUser === 'string' ? { id: uid('v'), name } : nameOrUser)
    await applyRoleChange(planId, lists)
  }

  /** 调整某人角色:participant(参与者)/ viewer(围观者) */
  async function setPersonRole(planId, personId, toRole) {
    const plan = plans.value.find((p) => p.id === planId)
    if (!plan || personId === plan.owner_id) return // 创建者不可降级
    const lists = roleLists(plan)
    const fromBoth = (from) => from.filter((x) => x.id !== personId)
    const person = [...lists.members, ...lists.viewers].find((x) => x.id === personId)
    if (!person) return
    if (toRole === 'participant') {
      lists.members = [...lists.members, person]
      lists.viewers = fromBoth(lists.viewers)
    } else {
      lists.viewers = [...lists.viewers, person]
      lists.members = fromBoth(lists.members)
    }
    await applyRoleChange(planId, lists)
  }

  /** 设置某成员的头像配色(索引),避免同首字成员头像雷同 */
  async function setPersonColor(planId, personId, color) {
    const plan = plans.value.find((p) => p.id === planId)
    if (!plan) return
    const members = (plan.members || []).map((m) => (m.id === personId ? { ...m, color } : m))
    const viewers = (plan.viewers || []).map((v) => (v.id === personId ? { ...v, color } : v))
    await updatePlan(planId, { members, viewers })
  }

  /** 移出计划 */
  async function removePerson(planId, personId) {
    const plan = plans.value.find((p) => p.id === planId)
    if (!plan || personId === plan.owner_id) return
    const lists = roleLists(plan)
    lists.members = lists.members.filter((x) => x.id !== personId)
    lists.viewers = lists.viewers.filter((x) => x.id !== personId)
    await applyRoleChange(planId, lists)
  }

  /** 本人以参与者身份加入(未匹配到角色的访客使用) */
  async function joinAsParticipant(planId) {
    const me = auth.user
    if (!me) return
    await inviteParticipant(planId, { id: me.id, name: me.name })
  }

  return {
    plans,
    currentId,
    currentPlan,
    loaded,
    loadError,
    retrying,
    init,
    reload,
    setCurrent,
    createPlan,
    updatePlan,
    duplicatePlan,
    removePlan,
    myRole,
    isManager,
    canEditContent,
    peopleOf,
    inviteParticipant,
    inviteViewer,
    setPersonRole,
    setPersonColor,
    removePerson,
    joinAsParticipant,
    trash,
    restorePlan,
    purgePlan,
    clearTrash
  }
})
