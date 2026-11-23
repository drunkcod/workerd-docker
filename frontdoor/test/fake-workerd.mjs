// A stand-in for `workerd serve` that speaks just enough of its command line and control protocol
// for the pool tests: it honours --socket-addr=<name>=<host>:<port> and --control-fd=<n>, and
// reports the port it really bound as one JSON line on that fd.
//
// FAKE_MODE: "crash" exits at once, "silent" runs but never reports a port, anything else behaves.
import { writeSync } from "node:fs";
import { createServer } from "node:http";

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const [socket, addr] = arg("socket-addr").split(/=(.*)/s);
const [host, port] = addr.split(/:(?=[^:]*$)/);
const controlFd = Number(arg("control-fd"));

if (process.env.FAKE_MODE === "crash") process.exit(3);

const server = createServer((req, res) => {
  if (req.url === "/env") return res.end(JSON.stringify({ env: Object.keys(process.env).sort(), argv: process.argv.slice(2), cwd: process.cwd() }));
  if (req.url === "/die") return process.exit(1);
  if (req.url === "/pid") return res.end(String(process.pid));
  res.end("ok");
});
server.listen(Number(port), host, () => {
  if (process.env.FAKE_MODE === "silent") return;
  writeSync(controlFd, `${JSON.stringify({ event: "listen", socket, port: server.address().port })}\n`);
});
process.on("SIGTERM", () => process.exit(0));
