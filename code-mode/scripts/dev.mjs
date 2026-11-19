#!/usr/bin/env node
// Runs dist/ in the pinned workerd image with the project mounted, for
// `npm run dev` (nodemon restarts this on every rebuild). Needs Docker.
//   JWT_SECRET (default "dev-secret"), PORT (default 8080), WORKERD_IMAGE.
import { spawn, spawnSync } from "node:child_process";
import { workerdImage } from "./lib.mjs";

const name = "workerd-dev";
const port = process.env.PORT ?? "8080";
const stop = () => spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });

stop();
const child = spawn(
  "docker",
  [
    "run", "--rm", "--init", "--sig-proxy=false", "--name", name, "--memory=128m",
    "-e", `JWT_SECRET=${process.env.JWT_SECRET ?? "dev-secret"}`,
    "-v", `${process.cwd()}:/worker`, "-p", `${port}:8080`,
    workerdImage(), "serve", "--experimental", "worker.capnp",
  ],
  { stdio: "inherit" },
);
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    stop();
    process.exit(0);
  });
}
child.on("exit", (code) => process.exit(code ?? 1));
