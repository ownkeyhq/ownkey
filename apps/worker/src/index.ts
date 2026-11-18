import { app } from "./app";
import { queue } from "./queues";

export default {
  fetch: app.fetch,
  queue,
} satisfies ExportedHandler<Env>;
