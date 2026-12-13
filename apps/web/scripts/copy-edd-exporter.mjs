import { copyFile, mkdir } from "node:fs/promises";

const source = new URL("../../../scripts/edd/export.php", import.meta.url);
// Outside dist/assets, which the Worker serves to anyone; only the signed-in route reads it.
const output = new URL("../dist/edd/", import.meta.url);

await mkdir(output, { recursive: true });
await copyFile(source, new URL("export.php", output));
