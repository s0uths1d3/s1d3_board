<script setup lang="ts">
/**
 * 分类选择器（CategorySelect）
 *
 * 基于 UiDropdown：面板 Teleport 到 body + fixed 定位，避免被调用方容器裁切；
 * 空间不足自动上翻、越界收进视口。
 * 面板含删除按钮与新增输入框（交互中不应收起），故 close-on-select=false，
 * 选择/新增成功后通过受控 open 收起。
 */
import { ref, computed, watch, nextTick } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useDisplayNames } from '~/composables/useDisplayNames'

const { t } = useI18n();
const { categoryName } = useDisplayNames()
import { useCategories } from '~/composables/useCategories'

const props = defineProps<{
  modelValue: string
  placeholder?: string
}>()

// placeholder 未传时回退为「分类」；prop 默认值会被提升到 setup 外，故用 computed
const placeholderText = computed(() => props.placeholder ?? t('todo.category'))

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'category-delete', name: string, rect?: DOMRect): void
}>()

const { categories, addCategory } = useCategories()

const open = ref(false)
const newName = ref('')
const inputEl = ref<HTMLInputElement | null>(null)
/** 新增失败提示（重名等）：显示在输入框上方，成功后自动清除 */
const errorMsg = ref('')

const select = (c: string) => {
  emit('update:modelValue', c)
  open.value = false
}

/** 删除分类：交由父组件弹确认窗口并持久化（附带触发位置，用于确认窗口就近定位） */
const onDelete = (c: string, e?: MouseEvent) => {
  const btn = (e?.target as HTMLElement | undefined)?.closest?.('button') as HTMLElement | null
  emit('category-delete', c, btn?.getBoundingClientRect())
}

/** 新增分类并选中；失败（重名）时保留输入并提示，不再静默清空让用户无从得知 */
const submitNew = async () => {
  const name = newName.value.trim()
  if (!name) return
  const ok = await addCategory(name)
  if (ok) {
    errorMsg.value = ''
    newName.value = ''
    emit('update:modelValue', name)
    open.value = false
  } else {
    errorMsg.value = t('todo.category_exists')
  }
}

// 展开时聚焦新增输入框；收起时清空未提交内容
watch(open, (v) => {
  if (v) {
    errorMsg.value = ''
    nextTick(() => inputEl.value?.focus())
  } else {
    newName.value = ''
  }
})
</script>

<template>
  <UiDropdown
      v-model:open="open"
      class="w-auto max-w-[13rem]"
      align="center"
      :close-on-select="false"
      aria-label="分类"
      panel-class="glass-card w-max min-w-40 max-w-64 rounded-xl p-1 shadow-float"
  >
    <template #trigger="{ open: isOpen }">
      <label
          class="flex w-full cursor-pointer items-center justify-between gap-2 whitespace-nowrap rounded-xl border border-accent bg-surface-field px-3 py-2 text-sm transition-colors duration-300 ease-soft focus:border-gold focus:outline-hidden"
          :class="isOpen ? 'border-gold' : ''"
      >
        <span class="truncate" :class="modelValue ? 'text-ink' : 'text-ink-faint'">{{ categoryName(modelValue) || placeholderText }}</span>
        <svg class="ico ico-tag h-4 w-4 shrink-0 text-gold" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
             stroke-linecap="round" stroke-linejoin="round">
          <path d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z" />
        </svg>
      </label>
    </template>
    <ul class="p-1">
      <li v-for="c in categories" :key="c">
        <div
            class="flex w-full items-center rounded-md text-sm text-ink transition-colors hover:bg-secondary"
            :class="c === modelValue ? 'bg-gold/20 font-semibold' : ''"
        >
          <button
              type="button"
              class="flex-1 truncate whitespace-nowrap px-2 py-1.5 text-left"
              @click="select(c)"
          >
            {{ categoryName(c) }}
          </button>
          <button
              type="button"
              v-tip="t('common.delete_category')"
              class="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-danger transition-all duration-200 ease-soft hover:bg-danger/10 active:scale-90"
              @click.stop="onDelete(c, $event)"
          >
            <svg class="ico ico-x h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                 stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </li>
      <li class="mt-1 border-t border-accent/60 pt-1" data-dd-keep-open>
        <div v-if="errorMsg" class="mb-1 px-1 text-xs text-danger">{{ errorMsg }}</div>
        <input
            ref="inputEl"
            v-model="newName"
            type="text"
            :placeholder="t('todo.new_category_placeholder')"
            maxlength="10"
            class="w-36 rounded-md border border-accent bg-surface-field px-2 py-1.5 text-sm text-ink placeholder:text-ink-faint focus:border-gold focus:outline-hidden"
            @keydown.enter.prevent="submitNew"
        />
      </li>
    </ul>
  </UiDropdown>
</template>
