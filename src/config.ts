export interface DemoCredentials {
  username: string;
  password: string;
  resetInterval: string;
}

export function getDemoCredentials(env: Record<string, unknown>): DemoCredentials {
  const rawUser = typeof env.RIN_DEMO_USERNAME === "string" ? env.RIN_DEMO_USERNAME.trim() : "";
  const rawPass = typeof env.RIN_DEMO_PASSWORD === "string" ? env.RIN_DEMO_PASSWORD.trim() : "";
  const rawInterval =
    typeof env.RIN_DEMO_RESET_INTERVAL === "string" ? env.RIN_DEMO_RESET_INTERVAL.trim() : "";
  return {
    username: rawUser || "demo",
    password: rawPass || "demo1234",
    resetInterval: rawInterval || "hourly",
  };
}
