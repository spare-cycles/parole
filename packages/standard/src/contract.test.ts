import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = import.meta.dirname;

function importsOf(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(/^(?:import|export)[^;]*?from "([^"]+)"/gms)].map(
    (match) => match[1] ?? "",
  );
}

// Walks contract.ts's import graph: a Node built-in, amqplib or hono middleware reaching a browser bundle breaks the web client.
function reachableSpecifiers(entry: string): Set<string> {
  const seen = new Set<string>();
  const external = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || seen.has(file)) {
      continue;
    }
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (specifier.startsWith(".")) {
        queue.push(
          path.join(path.dirname(file), specifier.replace(/\.js$/, ".ts")),
        );
      } else {
        external.add(specifier);
      }
    }
  }
  return external;
}

describe("@parole/standard/contract", () => {
  it("imports only the schema library, never a Node built-in, amqplib or hono", () => {
    expect([...reachableSpecifiers(path.join(SRC, "contract.ts"))]).toEqual([
      "@hono/zod-openapi",
    ]);
  });
});
