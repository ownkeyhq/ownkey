import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { withReleaseFileWrite } from "../../../packages/core/src/releases/pause";

it("drains admitted writers and keeps the legacy version fenced after quota resume", async () => {
  const { FILES: files } = env;
  const prefix = "_ops/release-file-writes/";
  const pause = `${prefix}paused`;
  const quotaRequired = `${prefix}quota-required`;
  const active = () => files.list({ prefix: `${prefix}active/` });
  let admit!: () => void;
  const admitted = new Promise<void>((resolve) => {
    admit = resolve;
  });
  let finish!: () => void;
  const finishing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const completedKey = "release-file-pause-fixture/accepted";
  const accepted = withReleaseFileWrite(files, async () => {
    admit();
    await finishing;
    await files.put(completedKey, "accepted bytes");
  });
  try {
    await admitted;
    await files.put(pause, "");
    expect((await active()).objects).toHaveLength(1);
    const retry = (enforcement: "legacy" | "quota") =>
      withReleaseFileWrite(files, () => files.put(completedKey, "retried bytes"), enforcement);
    const paused = { code: "release_uploads_paused", status: 503 };

    await expect(retry("legacy")).rejects.toMatchObject(paused);
    finish();
    await accepted;
    expect((await active()).objects).toEqual([]);
    expect(await (await files.get(completedKey))?.text()).toBe("accepted bytes");

    // A failed quota deployment leaves the marker in place, including on the rollback version.
    await expect(retry("legacy")).rejects.toMatchObject(paused);
    await expect(retry("quota")).rejects.toMatchObject(paused);
    await files.put(quotaRequired, "");
    await expect(retry("quota")).rejects.toMatchObject(paused);

    await files.delete(pause);
    await expect(retry("legacy")).rejects.toMatchObject(paused);
    expect(await (await files.get(completedKey))?.text()).toBe("accepted bytes");
    await retry("quota");
    expect(await (await files.get(completedKey))?.text()).toBe("retried bytes");
    expect((await active()).objects).toEqual([]);
  } finally {
    finish();
    await accepted.catch(() => {});
    await files.delete([pause, quotaRequired, completedKey]);
  }
});
