import type { AdminPluginDefinition } from "@openrin/plugin-kernel/admin";
import { RinBadge, RinButton, RinCard, RinColumn, RinRow } from "@openrin/ui";
import { Info, LogIn } from "lucide-vue-next";
import { computed, defineComponent, h, onMounted, ref } from "vue";
import { useRouter } from "vue-router";

interface DemoInfoPayload {
  enabled: boolean;
  username: string;
  password: string;
  resetInterval: string;
}

function getDemoCopy(locale: string) {
  const lower = locale.toLowerCase();
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk")) {
    return {
      title: "演示模式",
      desc: "站點資料每小時自動重置。",
      signInBtn: "一鍵登入演示後台",
      signingIn: "登入中...",
      loginFailed: "演示登入失敗，請稍後再試。",
      username: "帳號",
      password: "密碼",
      badge: "演示模式 · 每小時重置",
    };
  }
  if (lower.startsWith("zh")) {
    return {
      title: "演示模式",
      desc: "站点数据每小时自动重置。",
      signInBtn: "一键登录演示后台",
      signingIn: "登录中...",
      loginFailed: "演示登录失败，请稍后重试。",
      username: "账号",
      password: "密码",
      badge: "演示模式 · 每小时重置",
    };
  }
  if (lower.startsWith("ja")) {
    return {
      title: "デモモード",
      desc: "データは1時間ごとに自動リセットされます。",
      signInBtn: "デモ管理画面へワンクリックログイン",
      signingIn: "ログイン中...",
      loginFailed: "デモログインに失敗しました。",
      username: "ユーザー名",
      password: "パスワード",
      badge: "デモ · 毎時リセット",
    };
  }
  return {
    title: "Demo Mode",
    desc: "Site data resets automatically every hour.",
    signInBtn: "One-Click Demo Sign In",
    signingIn: "Signing in...",
    loginFailed: "Demo sign-in failed. Please retry.",
    username: "User",
    password: "Pass",
    badge: "Demo · Hourly reset",
  };
}

function createDemoOverlay(locale: { readonly value: string }) {
  return defineComponent({
    name: "DemoModeOverlay",
    setup() {
      const router = useRouter();
      const info = ref<DemoInfoPayload | null>(null);
      const signingIn = ref(false);
      const errorMsg = ref("");

      const routePath = computed(() => router.currentRoute.value.path);
      const isLoginRoute = computed(() => routePath.value === "/login");
      const isAuthRoute = computed(() => routePath.value === "/login" || routePath.value === "/setup");

      onMounted(async () => {
        try {
          const res = await fetch("/api/v1/plugins/demo-mode/info", {
            headers: { Accept: "application/json" },
          });
          if (!res.ok) return;
          const data = (await res.json()) as DemoInfoPayload;
          if (data?.enabled) {
            info.value = data;
          }
        } catch {
          // Ignore transient network errors
        }
      });

      async function signInDemo() {
        if (!info.value || signingIn.value) return;
        signingIn.value = true;
        errorMsg.value = "";
        try {
          const res = await fetch("/api/v1/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              username: info.value.username,
              password: info.value.password,
              mode: "cookie",
            }),
          });
          if (!res.ok) {
            errorMsg.value = getDemoCopy(locale.value).loginFailed;
            return;
          }
          window.location.assign("/admin/");
        } catch {
          errorMsg.value = getDemoCopy(locale.value).loginFailed;
        } finally {
          signingIn.value = false;
        }
      }

      return () => {
        if (!info.value?.enabled) return null;
        const copy = getDemoCopy(locale.value);

        if (isLoginRoute.value) {
          return h(
            "div",
            {
              style:
                "position: fixed; left: 50%; bottom: 1.25rem; transform: translateX(-50%); z-index: 40; width: min(360px, calc(100vw - 2rem));",
            },
            [
              h(
                RinCard,
                { variant: "elevated", padding: "sm" },
                {
                  default: () =>
                    h(
                      RinColumn,
                      { gap: 2 },
                      {
                        default: () => [
                          h(
                            RinRow,
                            { gap: 2, align: "center", justify: "between" },
                            {
                              default: () => [
                                h(
                                  RinRow,
                                  { gap: 2, align: "center" },
                                  {
                                    default: () => [
                                      h(Info, { size: 15 }),
                                      h(RinBadge, { tone: "accent" }, { default: () => copy.title }),
                                    ],
                                  },
                                ),
                                h(
                                  "span",
                                  { class: "rin-text", "data-size": "xs", "data-tone": "muted" },
                                  copy.desc,
                                ),
                              ],
                            },
                          ),
                          h(
                            RinRow,
                            { gap: 2, align: "center", wrap: true },
                            {
                              default: () => [
                                h(
                                  RinBadge,
                                  { tone: "muted" },
                                  { default: () => `${copy.username}: ${info.value!.username}` },
                                ),
                                h(
                                  RinBadge,
                                  { tone: "muted" },
                                  { default: () => `${copy.password}: ${info.value!.password}` },
                                ),
                              ],
                            },
                          ),
                          errorMsg.value
                            ? h(
                                "p",
                                { class: "rin-text", "data-size": "xs", "data-tone": "danger" },
                                errorMsg.value,
                              )
                            : null,
                          h(
                            RinButton,
                            {
                              variant: "primary",
                              size: "sm",
                              disabled: signingIn.value,
                              style: "width: 100%;",
                              onClick: signInDemo,
                            },
                            {
                              default: () => [
                                h(LogIn, { size: 14 }),
                                h("span", signingIn.value ? copy.signingIn : copy.signInBtn),
                              ],
                            },
                          ),
                        ],
                      },
                    ),
                },
              ),
            ],
          );
        }

        if (!isAuthRoute.value) {
          return h(
            "div",
            {
              style:
                "position: fixed; right: 1rem; bottom: 1rem; z-index: 35; pointer-events: none;",
            },
            [h(RinBadge, { tone: "accent" }, { default: () => copy.badge })],
          );
        }

        return null;
      };
    },
  });
}

const plugin: AdminPluginDefinition = {
  id: "demo-mode",
  inject: ["admin"],
  apply(ctx) {
    const admin = ctx.require("admin");
    ctx.onDispose(
      admin.addSlot("root:overlay", {
        id: "demo-mode:overlay",
        component: createDemoOverlay(admin.locale),
      }),
    );
  },
};

export default plugin;
