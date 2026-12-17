import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { buildOpenApiDocument } from "../src/openapi.js";

const outPath = fileURLToPath(new URL("../src/openapi.yaml", import.meta.url));
writeFileSync(outPath, stringify(buildOpenApiDocument()), "utf-8");
console.log(`Wrote ${outPath}`);
