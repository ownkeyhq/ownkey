import { app } from "./app";
import { queue, scheduled } from "./queues";

export default {
  fetch: app.fetch,
  queue,
  scheduled,
} satisfies ExportedHandler<Env>;
