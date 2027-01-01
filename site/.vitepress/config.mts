import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type DefaultTheme } from "vitepress";

const HERE = dirname(fileURLToPath(import.meta.url));
const SITE_ROOT = resolve(HERE, "..");
const SIDEBAR_PATH = resolve(SITE_ROOT, "generated/sidebar.json");

function loadSidebar(): DefaultTheme.Sidebar {
  if (!existsSync(SIDEBAR_PATH)) {
    return [];
  }
  return JSON.parse(readFileSync(SIDEBAR_PATH, "utf8")) as DefaultTheme.Sidebar;
}

export default defineConfig({
  title: "chdf",
  description:
    "Typed data models and analytics over ClickHouse in TypeScript and JavaScript: one fluent chain compiles to one deterministic SELECT.",
  base: "/chdf/",
  srcDir: "./generated",
  outDir: "./dist",
  cleanUrls: true,
  lastUpdated: false,
  appearance: true,
  ignoreDeadLinks: [/^\/play\/?$/, /^\/chdf\/play\/?$/, /^\/(?:chdf\/)?llms(?:-full)?\.txt$/],

  head: [
    [
      "link",
      {
        rel: "icon",
        href: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='3' fill='%231a1916'/%3E%3Ctext x='16' y='21' text-anchor='middle' font-family='ui-monospace,monospace' font-size='13' font-weight='600' fill='%23fdfcf9'%3Ech%3C/text%3E%3C/svg%3E",
      },
    ],
    [
      "script",
      { id: "sync-chdf-theme" },
      "try{var p=localStorage.getItem('chdf.playground.theme'),v=localStorage.getItem('vitepress-theme-appearance');if(!v&&(p==='dark'||p==='light'))localStorage.setItem('vitepress-theme-appearance',p);}catch{}",
    ],
  ],

  themeConfig: {
    siteTitle: "chdf",
    nav: [
      { text: "Guide", link: "/guide/quickstart", activeMatch: "^/guide/" },
      { text: "Packs", link: "/packs/", activeMatch: "^/packs/" },
      { text: "API", link: "/api/", activeMatch: "^/api/" },
      { text: "Examples", link: "/examples/", activeMatch: "^/examples/" },
      { text: "Errors", link: "/errors/", activeMatch: "^/errors/" },
      { text: "Playground", link: "/play/", target: "_self" },
    ],
    sidebar: loadSidebar(),
    search: {
      provider: "local",
    },
    socialLinks: [{ icon: "github", link: "https://github.com/DevinRB/chdf" }],
    outline: {
      level: [2, 3],
    },
    footer: {
      message: "Apache-2.0 Licensed · Zero runtime dependencies in core",
      copyright: "chdf — Not affiliated with ClickHouse, Inc.",
    },
  },
});
