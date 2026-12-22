import { startTestSite } from "./site.mjs";

const host = process.env.BROWSER_TESTSITE_HOST || "0.0.0.0";
const port = Number(process.env.BROWSER_TESTSITE_PORT || 8081);
const healthMode = process.argv[2] || "normal";
if (!["normal", "abnormal", "missing", "slow", "watch"].includes(healthMode)) {
  console.error("invalid health mode");
  process.exit(2);
}
const site = await startTestSite({ host, port, healthMode });
console.log(`isolated test site listening on ${host}:${site.port}`);
const shutdown = async () => {
  await site.close().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
