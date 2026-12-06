<script setup>
// ============================================================
// 后端连接失败横幅
// 用于告诉用户「是连不上后端,不是你的数据没了」,并提供重试入口。
// 由 plans/content store 的 loadError 驱动。
// ============================================================
import { ref } from 'vue'
import BaseButton from './BaseButton.vue'

defineProps({
  title: { type: String, default: '数据读取失败' },
  message: { type: String, default: '' },
  detail: { type: String, default: '' },
  host: { type: String, default: '' },
  loading: { type: Boolean, default: false }
})

const emit = defineEmits(['retry'])
const showDetail = ref(false)
</script>

<template>
  <div class="card border border-rose/25 bg-rose/[0.06] p-4 sm:p-5" role="alert">
    <div class="flex items-start gap-3">
      <span class="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-rose/15 text-[15px] text-rose">
        <i class="fa-solid fa-plug-circle-xmark" aria-hidden="true"></i>
      </span>
      <div class="min-w-0 flex-1">
        <p class="text-[14px] font-semibold text-ink">{{ title }}</p>
        <p v-if="message" class="muted mt-1 text-[12.5px] leading-relaxed">{{ message }}</p>
        <p v-if="host" class="mt-2 break-all font-mono text-[11.5px] text-muted">
          <i class="fa-solid fa-server mr-1" aria-hidden="true"></i>{{ host }}
        </p>
        <div class="mt-3 flex flex-wrap items-center gap-3">
          <BaseButton variant="soft" size="sm" icon="fa-rotate-right" :loading="loading" @click="emit('retry')">
            重试
          </BaseButton>
          <button
            v-if="detail"
            type="button"
            class="text-[12px] font-semibold text-muted transition-colors hover:text-ink-soft"
            @click="showDetail = !showDetail"
          >
            {{ showDetail ? '收起错误详情' : '查看错误详情' }}
          </button>
        </div>
        <pre
          v-if="showDetail && detail"
          class="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-surface-2/80 p-3 font-mono text-[11px] leading-relaxed text-muted"
        >{{ detail }}</pre>
      </div>
    </div>
  </div>
</template>
