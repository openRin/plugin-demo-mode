import { confirmDialog, RinButton, RinCard, RinColumn, RinRow, toast } from "@openrin/ui";
import { Info, RotateCcw } from "lucide-vue-next";
import { defineComponent, h, ref } from "vue";
import { type DemoInfoPayload, getDemoCopy } from "./admin-i18n.ts";

export function createDemoSettingsSection(locale: { readonly value: string }) {
  return defineComponent({
    name: "DemoModeSettingsSection",
    setup() {
      const rollingBack = ref(false);

      async function handleForceRollback() {
        if (rollingBack.value) return;
        const copy = getDemoCopy(locale.value);
        const confirmed = await confirmDialog({
          title: copy.confirmTitle,
          description: copy.confirmDesc,
          confirmLabel: copy.confirmAction,
          cancelLabel: copy.cancelAction,
          tone: "danger",
        });
        if (!confirmed) return;

        rollingBack.value = true;
        let reloaded = false;
        try {
          const res = await fetch("/api/v1/plugins/demo-mode/rollback", {
            method: "POST",
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (!res.ok) {
            toast.error(copy.rollbackFailed);
            return;
          }

          // Re-authenticate silently since resetDemoDatabase clears active sessions.
          try {
            const infoRes = await fetch("/api/v1/plugins/demo-mode/info", {
              headers: { Accept: "application/json" },
            });
            if (infoRes.ok) {
              const info = (await infoRes.json()) as DemoInfoPayload;
              if (info?.enabled) {
                await fetch("/api/v1/auth/login", {
                  method: "POST",
                  credentials: "same-origin",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    username: info.username,
                    password: info.password,
                    mode: "cookie",
                  }),
                });
              }
            }
          } catch {
            // Best-effort re-login; reload will still reflect restored state.
          }

          toast.success(copy.rollbackSuccess);
          reloaded = true;
          setTimeout(() => {
            window.location.reload();
          }, 400);
        } catch {
          toast.error(copy.rollbackFailed);
        } finally {
          if (!reloaded) {
            rollingBack.value = false;
          }
        }
      }

      return () => {
        const copy = getDemoCopy(locale.value);
        return h(
          RinCard,
          { variant: "elevated", padding: "md" },
          {
            default: () =>
              h(
                RinColumn,
                { gap: 3 },
                {
                  default: () => [
                    h(
                      RinRow,
                      { align: "center", justify: "between", gap: 3, wrap: true },
                      {
                        default: () => [
                          h(
                            RinRow,
                            { align: "center", gap: 2, wrap: true },
                            {
                              default: () => [
                                h(Info, { size: 15 }),
                                h(
                                  "h2",
                                  {
                                    class: "rin-text",
                                    "data-size": "sm",
                                    "data-weight": "semibold",
                                  },
                                  copy.settingsTitle,
                                ),
                              ],
                            },
                          ),
                          h(
                            RinRow,
                            { align: "center", gap: 2, wrap: true },
                            {
                              default: () => [
                                h(
                                  RinButton,
                                  {
                                    type: "button",
                                    variant: "danger",
                                    size: "sm",
                                    loading: rollingBack.value,
                                    disabled: rollingBack.value,
                                    onClick: handleForceRollback,
                                  },
                                  {
                                    default: () => [
                                      rollingBack.value ? null : h(RotateCcw, { size: 14 }),
                                      h(
                                        "span",
                                        rollingBack.value ? copy.rollingBack : copy.rollbackBtn,
                                      ),
                                    ],
                                  },
                                ),
                              ],
                            },
                          ),
                        ],
                      },
                    ),
                    h(
                      "p",
                      {
                        class: "rin-text admin-section-desc",
                        "data-size": "xs",
                        "data-tone": "muted",
                      },
                      copy.settingsDesc,
                    ),
                  ],
                },
              ),
          },
        );
      };
    },
  });
}
