export interface DemoInfoPayload {
  enabled: boolean;
  username: string;
  password: string;
  resetInterval: string;
}

export interface DemoCopy {
  title: string;
  desc: string;
  signInBtn: string;
  signingIn: string;
  loginFailed: string;
  username: string;
  password: string;
  badge: string;
  dismissBadge: string;
  settingsTitle: string;
  settingsDesc: string;
  rollbackBtn: string;
  rollingBack: string;
  confirmTitle: string;
  confirmDesc: string;
  confirmAction: string;
  cancelAction: string;
  rollbackSuccess: string;
  rollbackFailed: string;
}

export type SupportedLocale = "en" | "zh-CN" | "zh-TW" | "ja";

export const DEMO_COPY: Record<SupportedLocale, DemoCopy> = {
  "zh-TW": {
    title: "演示模式",
    desc: "站點資料每小時自動重置。",
    signInBtn: "一鍵登入演示後台",
    signingIn: "登入中...",
    loginFailed: "演示登入失敗，請稍後再試。",
    username: "帳號",
    password: "密碼",
    badge: "演示模式 · 每小時重置",
    dismissBadge: "隱藏演示提示",
    settingsTitle: "演示模式",
    settingsDesc:
      "強制將演示站文章、評論、動態與站點設定立即還原為初始備份（保留 R2 媒體庫、縮圖與瀏覽統計數據）。",
    rollbackBtn: "立即強制回滾",
    rollingBack: "正在回滾...",
    confirmTitle: "確認強制回滾演示資料？",
    confirmDesc:
      "目前演示期間修改或新增的所有文章、評論、動態與設定都會被立即清空並恢復為初始狀態。",
    confirmAction: "確認回滾",
    cancelAction: "取消",
    rollbackSuccess: "演示資料已回滾，正在重新整理頁面...",
    rollbackFailed: "強制回滾失敗，請稍後重試。",
  },
  "zh-CN": {
    title: "演示模式",
    desc: "站点数据每小时自动重置。",
    signInBtn: "一键登录演示后台",
    signingIn: "登录中...",
    loginFailed: "演示登录失败，请稍后重试。",
    username: "账号",
    password: "密码",
    badge: "演示模式 · 每小时重置",
    dismissBadge: "隐藏演示提示",
    settingsTitle: "演示模式",
    settingsDesc:
      "强制将演示站文章、评论、动态和站点设置立即还原为初始备份（保留 R2 媒体库、缩略图与浏览统计数据）。",
    rollbackBtn: "立即强制回滚",
    rollingBack: "正在回滚...",
    confirmTitle: "确认强制回滚演示数据？",
    confirmDesc:
      "当前演示期间修改或新增的所有文章、评论、动态与设置都会被立即清空并恢复为初始状态。",
    confirmAction: "确认回滚",
    cancelAction: "取消",
    rollbackSuccess: "演示数据已回滚，正在刷新页面...",
    rollbackFailed: "强制回滚失败，请稍后重试。",
  },
  ja: {
    title: "デモモード",
    desc: "データは1時間ごとに自動リセットされます。",
    signInBtn: "デモ管理画面へワンクリックログイン",
    signingIn: "ログイン中...",
    loginFailed: "デモログインに失敗しました。",
    username: "ユーザー名",
    password: "パスワード",
    badge: "デモ · 毎時リセット",
    dismissBadge: "デモ表示を閉じる",
    settingsTitle: "デモモード",
    settingsDesc:
      "デモサイトの記事・コメント・モーメント・設定を今すぐ初期バックアップに復元します（R2 メディア・サムネイル・アクセス統計は保持されます）。",
    rollbackBtn: "今すぐ強制ロールバック",
    rollingBack: "ロールバック中...",
    confirmTitle: "デモデータを強制ロールバックしますか？",
    confirmDesc:
      "デモ中に変更・追加された記事、コメント、モーメント、設定はすべて破棄され、初期状態に戻ります。",
    confirmAction: "ロールバック",
    cancelAction: "キャンセル",
    rollbackSuccess: "デモデータをロールバックしました。再読み込みします...",
    rollbackFailed: "ロールバックに失敗しました。しばらくしてから再試行してください。",
  },
  en: {
    title: "Demo Mode",
    desc: "Site data resets automatically every hour.",
    signInBtn: "One-Click Demo Sign In",
    signingIn: "Signing in...",
    loginFailed: "Demo sign-in failed. Please retry.",
    username: "User",
    password: "Pass",
    badge: "Demo · Hourly reset",
    dismissBadge: "Dismiss demo badge",
    settingsTitle: "Demo Mode",
    settingsDesc:
      "Immediately restore all demo posts, comments, moments, and site settings to the baseline backup (preserving R2 media, thumbnails, and visit analytics).",
    rollbackBtn: "Force Rollback",
    rollingBack: "Rolling back...",
    confirmTitle: "Force rollback demo data?",
    confirmDesc:
      "All posts, comments, moments, and settings modified or created during this session will be wiped and restored to baseline.",
    confirmAction: "Rollback Now",
    cancelAction: "Cancel",
    rollbackSuccess: "Demo data rolled back. Reloading...",
    rollbackFailed: "Force rollback failed. Please retry.",
  },
};

function resolveDemoLocale(locale: string): SupportedLocale {
  const lower = locale.toLowerCase();
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk")) return "zh-TW";
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  return "en";
}

export function getDemoCopy(locale: string): DemoCopy {
  return DEMO_COPY[resolveDemoLocale(locale)];
}
