import { type RinFeatureModulePlugin, Router } from "@openrin/contracts";
import { getDemoCredentials } from "./config.ts";
import { demoApiMiddleware } from "./guard.ts";
import { ensureDemoSeeded, resetDemoDatabase } from "./seed.ts";

const plugin: RinFeatureModulePlugin = {
  id: "demo-mode",
  name: "Demo Mode",
  description: "Curated bilingual sandbox with automatic hourly Cron rollback and safety guardrails.",
  version: "1.0.0",
  defaultEnabled: true,

  createApiRoutes() {
    const app = new Router();
    app.get("/info", (c) => {
      const creds = getDemoCredentials((c.env ?? {}) as Record<string, unknown>);
      return c.json({
        enabled: true,
        username: creds.username,
        password: creds.password,
        resetInterval: creds.resetInterval,
      });
    });
    return app;
  },

  apiMiddleware: demoApiMiddleware,

  async onBootstrap({ db, env }) {
    const mutated = await ensureDemoSeeded(db, env);
    return { mutated };
  },

  async onScheduled({ db, env }) {
    await resetDemoDatabase(db, env);
    return { skipDefault: true, invalidated: true };
  },
};

export default plugin;
