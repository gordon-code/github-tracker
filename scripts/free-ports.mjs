// Usage: node scripts/free-ports.mjs [count]
// Prints `count` (default 1) distinct free TCP ports, space-separated. All sockets stay open
// until every port is allocated, so the ports cannot collide with each other. Exits non-zero
// on a bad count, so a failed lookup stops the calling script instead of leaving it portless.
import { createServer } from "node:net";

const count = Number(process.argv[2] ?? "1");
if (!Number.isInteger(count) || count < 1) {
  console.error(`free-ports: invalid count "${process.argv[2]}"`);
  process.exit(1);
}
const servers = [];
await Promise.all(
  Array.from({ length: count }, () => {
    const server = createServer();
    servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, resolve);
    });
  }),
);
process.stdout.write(servers.map((s) => s.address().port).join(" "));
await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
