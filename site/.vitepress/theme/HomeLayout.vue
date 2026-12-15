<script setup lang="ts">
import { useData, withBase } from "vitepress";
import DefaultTheme from "vitepress/theme-without-fonts";
import { onMounted, onUnmounted, watch } from "vue";

const { Layout } = DefaultTheme;
const { frontmatter, isDark } = useData();

const PLAYGROUND_KEY = "chdf.playground.theme";
const VP_KEY = "vitepress-theme-appearance";

let writingPlayground = false;

function syncToPlayground(dark: boolean): void {
  if (typeof window === "undefined") return;
  writingPlayground = true;
  try {
    window.localStorage.setItem(PLAYGROUND_KEY, dark ? "dark" : "light");
  } catch {
    // Ignore storage quota or private-mode restrictions
  } finally {
    writingPlayground = false;
  }
}

function readExternalDarkOnPageShow(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const vp = window.localStorage.getItem(VP_KEY);
    if (vp === "dark") return true;
    if (vp === "light") return false;
    if (vp === "auto") {
      return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
    }
    const pg = window.localStorage.getItem(PLAYGROUND_KEY);
    if (pg === "dark") return true;
    if (pg === "light") return false;
  } catch {
    // Ignore storage restrictions
  }
  return null;
}

onMounted(() => {
  syncToPlayground(isDark.value);

  const stopWatch = watch(isDark, (dark) => {
    syncToPlayground(dark);
  });

  const onPageShow = (ev: PageTransitionEvent): void => {
    if (!ev.persisted) return;
    const ext = readExternalDarkOnPageShow();
    if (ext !== null && ext !== isDark.value) {
      isDark.value = ext;
    }
  };

  const onStorage = (ev: StorageEvent): void => {
    if (writingPlayground || ev.key !== PLAYGROUND_KEY) return;
    if (ev.newValue === "dark" && !isDark.value) isDark.value = true;
    else if (ev.newValue === "light" && isDark.value) isDark.value = false;
  };

  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("storage", onStorage);

  onUnmounted(() => {
    stopWatch();
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("storage", onStorage);
  });
});
</script>

<template>
  <Layout>
    <template #home-hero-after>
      <div v-if="frontmatter.telemetry?.length" class="chdf-home-band chdf-telemetry-band">
        <div class="chdf-home-inner">
          <div class="chdf-telemetry-strip" role="region" aria-label="Measured repository invariants">
            <template v-for="(item, idx) in frontmatter.telemetry" :key="idx">
              <span v-if="idx > 0" class="chdf-strip-dot" aria-hidden="true">·</span>
              <span class="chdf-strip-item">{{ item }}</span>
            </template>
          </div>
        </div>
      </div>

      <section v-if="frontmatter.specimen" class="chdf-home-band chdf-specimen-band" aria-label="Chain to SQL specimen">
        <div class="chdf-home-inner">
          <div class="chdf-specimen-frame">
            <div class="chdf-specimen-head">
              <span class="chdf-specimen-eyebrow">{{ frontmatter.specimen.eyebrow }}</span>
              <a class="chdf-specimen-try" :href="withBase(frontmatter.specimen.tryHref)" target="_self">{{ frontmatter.specimen.tryLabel }}</a>
            </div>
            <div class="chdf-specimen-grid">
              <div class="chdf-specimen-pane">
                <div class="chdf-pane-label">{{ frontmatter.specimen.leftLabel }}</div>
                <pre class="chdf-specimen-code"><code v-html="frontmatter.specimen.tsHtml"></code></pre>
              </div>
              <div class="chdf-specimen-pane chdf-specimen-pane-sql">
                <div class="chdf-pane-label">{{ frontmatter.specimen.rightLabel }}</div>
                <pre class="chdf-specimen-code chdf-specimen-sql"><code v-html="frontmatter.specimen.sqlHtml"></code></pre>
              </div>
            </div>
            <div class="chdf-specimen-footer">
              <template v-for="(g, idx) in frontmatter.specimen.guarantees" :key="idx">
                <span v-if="idx > 0" class="chdf-strip-dot" aria-hidden="true">·</span>
                <span class="chdf-guarantee-item">{{ g }}</span>
              </template>
            </div>
          </div>
        </div>
      </section>
    </template>
  </Layout>
</template>
