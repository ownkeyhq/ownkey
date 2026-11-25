import { copyFile, mkdir, readdir } from "node:fs/promises";

const library = new URL("../node_modules/circle-flags/", import.meta.url);
const flags = new URL("flags/", library);
const output = new URL("../dist/assets/flags/", import.meta.url);

await mkdir(output, { recursive: true });
const files = (await readdir(flags)).filter((name) => /^[a-z]{2}\.svg$/.test(name));
await Promise.all([
  ...files.map((name) => copyFile(new URL(name, flags), new URL(name, output))),
  copyFile(new URL("LICENSE.md", library), new URL("LICENSE.txt", output)),
]);
