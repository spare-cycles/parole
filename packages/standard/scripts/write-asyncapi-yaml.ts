import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { buildAsyncApiDocument } from "../src/asyncapi.js";

const outPath = fileURLToPath(new URL("../src/asyncapi.yaml", import.meta.url));
writeFileSync(outPath, stringify(buildAsyncApiDocument()), "utf-8");
console.log(`Wrote ${outPath}`);
