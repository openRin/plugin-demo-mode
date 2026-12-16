import { type RinD1Database, type RinFeatureModulePlugin, Router } from "@openrin/contracts";
import { getDemoCredentials } from "./config.ts";
import { demoApiMiddleware } from "./guard.ts";
import { resetDemoDatabase, seedDemoIfUninitialized } from "./seed.ts";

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

    app.post("/seed", async (c) => {
      const env = (c.env ?? {}) as Record<string, unknown>;
      const db = env.DB as RinD1Database | undefined;
      if (!db) {
        return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
      }
      const res = await seedDemoIfUninitialized(db, env);
      return c.json(res, res.seeded ? 201 : 200);
    });
    return app;
  },

  apiMiddleware: demoApiMiddleware,

  async onScheduled({ db, env }) {
    await resetDemoDatabase(db, env);
  },
};

export default plugin;
