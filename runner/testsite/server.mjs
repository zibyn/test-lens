import { startTestSite } from "./site.mjs";

const host = process.env.BROWSER_TESTSITE_HOST || "0.0.0.0";
const port = Number(process.env.BROWSER_TESTSITE_PORT || 8081);
const site = await startTestSite({ host, port });
console.log(`isolated test site listening on ${host}:${site.port}`);
const shutdown = async () => {
  await site.close().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
