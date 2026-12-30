<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';

interface MenuItem {
  label: string;
  danger?: boolean;
  /** 项首色点：与文字垂直居中对齐（items-center + shrink-0，修复色点与文字错位） */
  swatch?: string;
  action?: () => void;
  /** 颜色选择行：渲染一排色点（点击即拾色，应用后关闭菜单）；该项不触发 action */
  colorRow?: {
    colors: string[];
    active?: string;
    pick: (color: string) => void;
  };
}

const props = defineProps<{
  visible: boolean;
  x: number;
  y: number;
  items: MenuItem[];
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const menuRef = ref<HTMLElement | null>(null);
const menuStyle = ref<Record<string, string>>({ left: '0px', top: '0px' });

function close() {
  emit('close');
}

/** 点击菜单外部关闭（捕获阶段，避免菜单内点击也被误判） */
function onDocMouseDown(e: MouseEvent) {
  if (menuRef.value && !menuRef.value.contains(e.target as Node)) {
    close();
  }
}
/** Esc 关闭 */
function onDocKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape') close();
}

watch(
  () => props.visible,
  (v) => {
    if (v) {
      window.addEventListener('mousedown', onDocMouseDown, true);
      window.addEventListener('keydown', onDocKeyDown, true);
      // 渲染后校正位置：不超出视口；高度放不下时钳高 + 内部滚动（内容不被窗口边缘裁切）
      requestAnimationFrame(() => {
        if (!menuRef.value) return;
        const rect = menuRef.value.getBoundingClientRect();
        const pad = 8;
        const left = Math.min(props.x, window.innerWidth - rect.width - pad);
        const available = Math.max(0, window.innerHeight - 2 * pad);
        const maxHeight = rect.height > available ? `${Math.floor(available)}px` : '';
        menuStyle.value = {
          left: `${Math.max(pad, left)}px`,
          top: `${Math.max(pad, Math.min(props.y, window.innerHeight - (maxHeight ? available : rect.height) - pad))}px`,
          ...(maxHeight ? { maxHeight, overflowY: 'auto' } : {}),
        };
      });
    } else {
      window.removeEventListener('mousedown', onDocMouseDown, true);
      window.removeEventListener('keydown', onDocKeyDown, true);
    }
  },
);

onBeforeUnmount(() => {
  window.removeEventListener('mousedown', onDocMouseDown, true);
  window.removeEventListener('keydown', onDocKeyDown, true);
});
</script>

<template>
  <teleport to="body">
    <div
      v-if="visible"
      ref="menuRef"
      class="fixed z-[99999] min-w-40 rounded-2xl border border-accent bg-surface-field/95 p-1.5 shadow-float backdrop-blur"
      :style="menuStyle"
      @contextmenu.prevent
    >
      <!-- 普通项：色点（可选）+ 文字同行垂直居中 -->
      <button
        v-for="(item, i) in items.filter(it => !it.colorRow)"
        :key="i"
        type="button"
        class="flex w-full items-center gap-2 whitespace-nowrap rounded-xl px-3 py-2 text-left text-sm transition-colors duration-200 ease-soft"
        :class="item.danger ? 'text-danger hover:bg-danger/10' : 'text-ink hover:bg-secondary'"
        @click.stop="item.action?.(); close()"
      >
        <span
          v-if="item.swatch"
          class="h-3 w-3 shrink-0 rounded-full border border-white/60 shadow-xs"
          :style="{ backgroundColor: item.swatch }"
        ></span>
        {{ item.label }}
      </button>
      <!-- 颜色选择行：标签 + 一排色点（点选即应用；色点与文字同一基线居中） -->
      <div
        v-for="(item, i) in items.filter(it => !!it.colorRow)"
        :key="'row-' + i"
        class="flex w-full items-center gap-2 rounded-xl px-3 py-2"
      >
        <span class="shrink-0 text-sm text-ink">{{ item.label }}</span>
        <div class="flex flex-1 flex-wrap items-center justify-end gap-1.5">
          <button
            v-for="c in item.colorRow!.colors"
            :key="c"
            type="button"
            class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-white/60 shadow-xs transition-transform hover:scale-110"
            :class="item.colorRow!.active?.toLowerCase() === c.toLowerCase() ? 'ring-2 ring-gold ring-offset-1 ring-offset-transparent' : ''"
            :style="{ backgroundColor: c }"
            @click.stop="item.colorRow!.pick(c); close()"
          >
            <svg
              v-if="item.colorRow!.active?.toLowerCase() === c.toLowerCase()"
              class="h-2.5 w-2.5 text-white drop-shadow" fill="none" stroke="currentColor" viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="3.5" d="M5 13l4 4L19 7" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  </teleport>
</template>
