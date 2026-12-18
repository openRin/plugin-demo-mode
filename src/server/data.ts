import type { SupportedLocale } from "@openrin/contracts";

export {
  type DemoCommentSeed,
  type DemoFeedSeed,
  type DemoFriendSeed,
  type DemoMediaManifestEntry,
  type DemoMediaVariantRecord,
  type DemoMomentSeed,
  type DemoTranslationSeed,
  getDemoMediaSpecs,
  getDemoSeedArchive,
  loadDemoSeedData,
  resolveRelativeArchivePath,
  rewriteMarkdownImageRefs,
  type SeedArchiveData,
  type SeedImageSpec,
  type SeedMediaSpecsData,
} from "./archive-loader.ts";

export const DEMO_SITE_CONFIG = {
  siteName: "Rin Demo",
  siteDescription: "基于 Cloudflare Workers + D1 的边缘博客",
  siteAvatar: "https://docs.openrin.org/rin-icon.png",
  siteFavicon: "https://docs.openrin.org/rin-icon.png",
  siteFooterMd:
    "Rin Demo · 演示数据每小时自动重置 · 后台账号 `demo` / `demo1234` · [文档](https://docs.openrin.org)",
  activeThemeId: "shiue",
  themeSettings: {
    accentColor: "#d61c59",
    maxColumns: "4",
    enableMasonry: true,
    showCoverInList: true,
    showCoverInEntry: true,
    footerSince: "2020",
    articleLicense: "CC BY-NC-SA 4.0",
    articleLicenseUrl: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
  },
  i18n: {
    defaultLocale: "zh-CN" as SupportedLocale,
    enabledLocales: ["zh-CN", "en"] as SupportedLocale[],
    showUntranslatedInList: true,
  },
};
