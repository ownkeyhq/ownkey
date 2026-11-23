import type { Output } from "../../../api.ts";

type Step = Pick<Output<"imports.lemonsqueezy.run">, "done" | "progress" | "wait_seconds">;

export async function driveLemonImport(
  signal: AbortSignal,
  step: () => Promise<Step>,
  wait: (seconds: number) => Promise<void>,
) {
  while (!signal.aborted) {
    const result = await step();
    if (result.done || result.progress === "stalled" || signal.aborted) return;
    if (result.wait_seconds !== null && result.wait_seconds > 0) await wait(result.wait_seconds);
  }
}
