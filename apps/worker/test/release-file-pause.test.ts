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

it("rejects a request whose registration lands after the operator pauses and observes drain", async () => {
  const { FILES: files } = env;
  const marker = "_ops/release-file-writes/paused";
  const prefix = "_ops/release-file-writes/active/";
  const assetKey = "release-file-pause-fixture/late";
  let startRegistration!: () => void;
  const registrationStarted = new Promise<void>((resolve) => {
    startRegistration = resolve;
  });
  let finishRegistration!: () => void;
  const canRegister = new Promise<void>((resolve) => {
    finishRegistration = resolve;
  });
  const delayedFiles = new Proxy(files, {
    get(target, property, receiver) {
      if (property === "put") {
        return async (key: string, value: string) => {
          startRegistration();
          await canRegister;
          return target.put(key, value);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const upload = withReleaseFileWrite(delayedFiles, () => files.put(assetKey, "unexpected"));
  try {
    await registrationStarted;
    await files.put(marker, "");
    expect((await files.list({ prefix })).objects).toEqual([]);
    const rejected = expect(upload).rejects.toMatchObject({
      code: "release_uploads_paused",
      status: 503,
    });
    finishRegistration();
    await rejected;
    expect(await files.head(assetKey)).toBeNull();
    expect((await files.list({ prefix })).objects).toEqual([]);
  } finally {
    finishRegistration();
    await upload.catch(() => {});
    await files.delete([marker, assetKey]);
  }
});
