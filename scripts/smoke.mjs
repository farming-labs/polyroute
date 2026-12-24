#!/usr/bin/env node
// Builds the example app, starts the production output with plain `node`, and
// checks every route over real HTTP. With `--packed`, the example is copied out
// of the workspace and installed from a packed tarball, the way users get it.
// With `--workers`, every Rust, Go, and Python route runs on worker threads;
// TypeScript routes stay on the main thread. With `--server bun` or
// `--server deno`, the `bun` or `deno` on PATH serves the build instead.

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { benchmarkRoutes } from "./bench-routes.mjs";

const repo = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const packageDir = path.join(repo, "packages/polyroute");
const exampleDir = path.join(repo, "examples/polyglot");
const packed = process.argv.includes("--packed");
const runtimeIndex = process.argv.indexOf("--runtime");
const runtime = runtimeIndex === -1 ? "jco" : process.argv[runtimeIndex + 1];
if (runtime !== "jco" && runtime !== "wasmtime") {
  throw new Error('`--runtime` must be "jco" or "wasmtime".');
}
const workers = process.argv.includes("--workers");
if (workers && runtime === "wasmtime") {
  throw new Error(
    "`--workers` runs routes with jco, so it can't be combined with `--runtime wasmtime`.",
  );
}
const mode = workers ? "workers" : runtime;
const serverIndex = process.argv.indexOf("--server");
const server = serverIndex === -1 ? "node" : process.argv[serverIndex + 1];
const serverCommands = {
  node: [process.execPath],
  bun: ["bun"],
  // Read the route files, serve HTTP, and read `HOST` and `PORT`.
  deno: ["deno", "run", "--allow-read", "--allow-net", "--allow-env"],
};
if (!Object.hasOwn(serverCommands, server)) {
  throw new Error('`--server` must be "node", "bun", or "deno".');
}
if (server !== "node" && runtime === "wasmtime") {
  throw new Error(
    "`--runtime wasmtime` loads a Node addon, so it can't be combined with `--server bun` or `--server deno`.",
  );
}
const serverCommand = serverCommands[server];

function run(command, args, cwd) {
  console.log(`$ ${command} ${args.join(" ")}  (in ${path.relative(repo, cwd) || "."})`);
  // pnpm, npm, and npx are .cmd shims on Windows, which only a shell can run.
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0)
    throw new Error(`\`${command} ${args.join(" ")}\` exited with ${result.status}.`);
}

async function prepareWorkspaceApp() {
  run("pnpm", ["--filter", "@farming-labs/polyroute", "build"], repo);
  run("pnpm", ["--filter", "polyroute-example-polyglot", "build", "--mode", mode], repo);
  return { appDir: exampleDir, cleanup: async () => {} };
}

/**
 * Fails unless the tarball ships every Python module and none of the bytecode
 * caches that building a Python route writes next to them.
 */
async function checkPackedFiles(packOutput) {
  const files = new Set(JSON.parse(packOutput).files.map((file) => file.path));
  const modules = (await readdir(path.join(packageDir, "python")))
    .filter((name) => name.endsWith(".py"))
    .map((name) => `python/${name}`);
  const problems = [
    ...modules.filter((module) => !files.has(module)).map((module) => `${module} is missing`),
    ...[...files]
      .filter((file) => file.includes("__pycache__/"))
      .map((file) => `${file} shouldn't be there`),
  ];
  if (problems.length > 0) {
    throw new Error(
      `The packed tarball is wrong: ${problems.join(", ")}. Check \`files\` in packages/polyroute/package.json.`,
    );
  }
}

async function preparePackedApp() {
  const workDir = await mkdtemp(path.join(tmpdir(), "polyroute-smoke-"));
  run("pnpm", ["--filter", "@farming-labs/polyroute", "build"], repo);
  console.log(`$ pnpm pack --pack-destination ${workDir} --json  (in packages/polyroute)`);
  const pack = spawnSync("pnpm", ["pack", "--pack-destination", workDir, "--json"], {
    cwd: packageDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: process.platform === "win32",
  });
  if (pack.status !== 0) throw new Error(`\`pnpm pack\` exited with ${pack.status}.`);
  await checkPackedFiles(pack.stdout);
  const tarball = (await readdir(workDir)).find((file) => file.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("pnpm pack produced no tarball.");

  const appDir = path.join(workDir, "app");
  await cp(exampleDir, appDir, {
    recursive: true,
    filter: (source) =>
      !path
        .relative(exampleDir, source)
        .split(path.sep)
        .some((segment) => segment === "node_modules" || segment === "dist"),
  });
  const manifestPath = path.join(appDir, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.dependencies["@farming-labs/polyroute"] = `file:${path.join(workDir, tarball)}`;
  if (runtime === "wasmtime") {
    run(
      "pnpm",
      ["pack", "--pack-destination", workDir],
      path.join(repo, "packages/polyroute-wasmtime"),
    );
    const nativeTarball = (await readdir(workDir)).find(
      (file) => file.endsWith(".tgz") && file !== tarball,
    );
    if (nativeTarball === undefined)
      throw new Error("Packing the native addon produced no tarball.");
    manifest.dependencies["@farming-labs/polyroute-wasmtime"] =
      `file:${path.join(workDir, nativeTarball)}`;
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  run("npm", ["install", "--no-audit", "--no-fund"], appDir);
  run("npx", ["vite", "build", "--mode", mode], appDir);
  return { appDir, cleanup: () => rm(workDir, { recursive: true, force: true }) };
}

/**
 * Fails unless the build wrote a worker chunk for every route polyroute
 * builds, so a build that ignored `experimental.workers` can't pass the HTTP
 * checks on the main thread.
 */
async function checkWorkerDeployment(appDir) {
  const routes = (await readdir(path.join(appDir, "app"), { recursive: true })).filter((file) =>
    /(^|[\\/])route\.(rs|go|py|blood)$/.test(file),
  );
  const chunks = (await readdir(path.join(appDir, "dist"), { recursive: true })).filter((file) =>
    /(^|[\\/])polyroute-worker-[^\\/]+\.js$/.test(file),
  );
  if (routes.length === 0 || chunks.length !== routes.length) {
    throw new Error(
      `The workers build must write one worker chunk per route polyroute builds: found ${chunks.length} for ${routes.length} routes.`,
    );
  }
}

async function checkNativeDeployment(appDir) {
  const dist = path.join(appDir, "dist");
  const addons = (await readdir(dist, { recursive: true })).filter((file) =>
    file.endsWith(".node"),
  );
  if (addons.length !== 1) {
    throw new Error(
      `The native deployment must contain exactly one runtime addon; found ${addons.length}.`,
    );
  }
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
       import { createRequire } from "node:module";
       const addon = createRequire(import.meta.url)(process.argv[1]);
       assert.equal(typeof addon.Route, "function");
       assert.equal(typeof addon.precompile, "undefined", "The deployed addon must not include a compiler.");`,
      path.join(dist, addons[0]),
    ],
    { cwd: appDir, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error("The deployed native addon failed its compiler-free runtime check.");
  }
}

/** Whether the runtime that serves the build has JSPI, which jco's outbound routes need. */
function serverHasJspi() {
  const code = 'console.log(typeof WebAssembly.Suspending === "function")';
  const args = server === "deno" ? ["eval", code] : ["-e", code];
  const result = spawnSync(serverCommand[0], args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`\`${serverCommand[0]} ${args[0]}\` exited with ${result.status}.`);
  }
  return result.stdout.trim() === "true";
}

function startServer(appDir) {
  const child = spawn(serverCommand[0], [...serverCommand.slice(1), "dist/server.js"], {
    cwd: appDir,
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ready = new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      const match = output.match(/listening on (http:\/\/\S+)/);
      if (match) resolve(match[1]);
    });
    child.on("exit", (code) =>
      reject(new Error(`The server exited with ${code} before it was ready.`)),
    );
  });
  return { child, ready };
}

const checks = [
  {
    name: "TypeScript route",
    path: "/api/hello",
    status: 200,
    body: '{"message":"Hello from TypeScript"}',
  },
  {
    name: "Rust route with a query",
    path: "/api/primes?limit=100",
    status: 200,
    body: '{"limit":100,"primes":25}',
  },
  {
    name: "Rust route reads the request body",
    path: "/api/shout",
    method: "POST",
    send: "polyroute",
    status: 200,
    body: "POLYROUTE",
  },
  {
    name: "Rust route rejects other methods",
    path: "/api/primes",
    method: "DELETE",
    status: 405,
    body: "",
  },
  {
    name: "Python route uses the standard library",
    path: "/api/stats",
    method: "POST",
    send: "[1, 2, 3, 4]",
    status: 200,
    body: '{"count":4,"mean":2.5,"median":2.5}',
  },
  {
    name: "Python route rejects bad input",
    path: "/api/stats",
    method: "POST",
    send: '"nope"',
    status: 400,
  },
  {
    name: "Go route reads the query",
    path: "/api/slug?text=Hello%20World,%20Farm!",
    status: 200,
    body: '{"slug":"hello-world-farm","text":"Hello World, Farm!"}\n',
  },
  {
    name: "Blood route with a query",
    path: "/api/primes-blood?limit=100",
    status: 200,
    body: '{"limit":100,"primes":25}',
  },
  {
    name: "Blood route rejects other methods",
    path: "/api/primes-blood",
    method: "DELETE",
    status: 405,
    body: "",
  },
  // Native outbound doesn't require JSPI; jco needs Node 24, Bun 1.3.10, Deno 2.3.2, or later.
  runtime === "wasmtime" || serverHasJspi()
    ? {
        name: "Rust route calls another route over HTTP",
        path: "/api/relay",
        status: 200,
        body: '{"relayed":{"message":"Hello from TypeScript"}}',
      }
    : {
        name: "Rust route that sends requests fails without JSPI",
        path: "/api/relay",
        status: 500,
      },
  { name: "unknown path", path: "/api/missing", status: 404 },
  ...benchmarkRoutes
    .filter((route) => route.matchedOnly && route.language === "TypeScript")
    .map((route) => ({ ...route, status: 200 })),
];

const { appDir, cleanup } = packed ? await preparePackedApp() : await prepareWorkspaceApp();
try {
  if (runtime === "wasmtime") await checkNativeDeployment(appDir);
  if (workers) await checkWorkerDeployment(appDir);
} catch (error) {
  await cleanup();
  throw error;
}
const { child, ready } = startServer(appDir);
let failures = 0;
try {
  const origin = await ready;
  for (const check of checks) {
    const response = await fetch(`${origin}${check.path}`, {
      method: check.method ?? "GET",
      body: check.send,
    });
    const body = await response.text();
    const ok =
      response.status === check.status && (check.body === undefined || body === check.body);
    if (!ok) failures++;
    console.log(
      `${ok ? "ok  " : "FAIL"} ${check.name}: ${response.status} ${JSON.stringify(body)}`,
    );
  }
} finally {
  // Windows keeps a running process's working directory locked, so the packed
  // app's folder can only be removed after the server has actually exited.
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  await cleanup();
}

if (failures > 0) {
  console.error(`${failures} of ${checks.length} checks failed.`);
  process.exit(1);
}
console.log(
  `All ${checks.length} checks passed (${runtime}${workers ? ", Rust, Go, and Python on worker threads" : ""}, ${packed ? "packed tarball" : "workspace"}${server === "node" ? "" : `, served by ${server}`}).`,
);
