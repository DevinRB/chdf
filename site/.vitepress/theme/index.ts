import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme-without-fonts";
import "../../../design/tokens.css";
import "./fonts.css";
import "./custom.css";
import HomeLayout from "./HomeLayout.vue";

export default {
  extends: DefaultTheme,
  Layout: HomeLayout,
  enhanceApp(ctx) {
    DefaultTheme.enhanceApp?.(ctx);
  },
} satisfies Theme;
