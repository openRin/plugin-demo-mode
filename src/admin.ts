import { RinBadge, RinCard, RinColumn, RinRow } from "@openrin/ui";
import { Info } from "lucide-vue-next";
import { defineComponent, h, onMounted, ref } from "vue";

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
      desc: "已自動填入演示帳號，站點資料每小時自動重置。",
      username: "使用者名稱",
      password: "密碼",
      badge: "演示模式 · 每小時重置",
    };
  }
  if (lower.startsWith("zh")) {
    return {
      title: "演示模式",
      desc: "已自动填入演示账号，站点数据每小时自动重置。",
      username: "用户名",
      password: "密码",
      badge: "演示模式 · 每小时重置",
    };
  }
  if (lower.startsWith("ja")) {
    return {
      title: "デモモード",
      desc: "デモ用アカウントを入力済みです。データは1時間ごとに自動リセットされます。",
      username: "ユーザー名",
      password: "パスワード",
      badge: "デモ · 毎時リセット",
    };
  }
  return {
    title: "Demo Mode",
    desc: "Pre-filled demo credentials. Data resets automatically every hour.",
    username: "Username",
    password: "Password",
    badge: "Demo · Hourly reset",
  };
}

const DemoLoginNotice = defineComponent({
  name: "DemoLoginNotice",
  props: {
    locale: { type: String, default: "zh-CN" },
  },
  emits: ["prefill"],
  setup(props, { emit }) {
    const info = ref<DemoInfoPayload | null>(null);

    onMounted(async () => {
      try {
        const res = await fetch("/api/v1/plugins/demo-mode/info", {
          headers: { Accept: "application/json" },
        });
        if (!res.ok) return;
        const data = (await res.json()) as DemoInfoPayload;
        if (data?.enabled) {
          info.value = data;
          emit("prefill", { username: data.username, password: data.password });
        }
      } catch {
        // Ignore network errors on login notice
      }
    });

    return () => {
      if (!info.value?.enabled) return null;
      const copy = getDemoCopy(props.locale);
      return h(
        RinCard,
        { variant: "bordered", padding: "sm" },
        {
          default: () =>
            h(
              RinColumn,
              { gap: 2 },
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
                    "p",
                    { class: "rin-text", "data-size": "xs", "data-tone": "muted" },
                    copy.desc,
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
                ],
              },
            ),
        },
      );
    };
  },
});

const DemoTopbarBadge = defineComponent({
  name: "DemoTopbarBadge",
  props: {
    locale: { type: String, default: "zh-CN" },
  },
  setup(props) {
    return () => h(RinBadge, { tone: "accent" }, { default: () => getDemoCopy(props.locale).badge });
  },
});

export default {
  id: "demo-mode",
  loginNotice: DemoLoginNotice,
  topbarBadge: DemoTopbarBadge,
};
