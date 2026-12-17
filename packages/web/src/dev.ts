import index from "./index.html";

const server = Bun.serve({
  port: Number(process.env.PORT ?? 5173),
  routes: { "/*": index },
  development: true,
});
// biome-ignore lint/suspicious/noConsole: dev-server entrypoint startup log.
console.log(`Parole web client on ${server.url}`);
