import type { AdminPluginDefinition } from "@openrin/plugin-kernel/admin";
import { RinBadge, RinButton, RinCard, RinColumn, RinRow } from "@openrin/ui";
import { Info, LogIn } from "lucide-vue-next";
import { computed, defineComponent, h, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { type DemoInfoPayload, getDemoCopy } from "./admin/admin-i18n.ts";
import { createDemoSettingsSection } from "./admin/DemoSettingsSection.ts";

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
    ctx.onDispose(
      admin.addSlot("settings:sections", {
        id: "demo-mode:settings",
        component: createDemoSettingsSection(admin.locale),
        order: 15,
      }),
    );
  },
};

export default plugin;
