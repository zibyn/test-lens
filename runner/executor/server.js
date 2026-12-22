// Entrypoint for the private hosted browser executor container.
import { redactText } from "../lib/evidence.js";
import { startHostedExecutor } from "./service.js";

let service;
try {
  service = await startHostedExecutor();
} catch (error) {
  console.error(`browser executor failed to start: ${redactText(error.message || String(error), 400)}`);
  process.exit(1);
}
const state = service.readyState();
if (state.ready) {
  console.log(`browser executor ready at ${service.url} (${service.readyState().executor?.display || "chromium"})`);
} else {
  console.error(`browser executor unavailable: ${state.reason}`);
}
const shutdown = async () => {
  await service.stop().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
