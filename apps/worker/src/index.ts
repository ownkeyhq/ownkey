import { app } from "./app";
import { queue, scheduled } from "./queues";

export { D1BackupWorkflow } from "./backup";

export default {
  fetch: app.fetch,
  queue,
  scheduled,
} satisfies ExportedHandler<Env>;
