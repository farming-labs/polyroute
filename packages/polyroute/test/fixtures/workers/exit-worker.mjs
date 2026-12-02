// A worker thread that exits when a request asks it to and otherwise answers
// 200, so a test can watch a pool lose a thread and start another.
import { parentPort } from "node:worker_threads";

parentPort.on("message", (message) => {
  if (message.kind === "fetch" && message.url.endsWith("/exit")) process.exit(3);
  parentPort.postMessage({
    id: message.id,
    ok: true,
    response: { status: 200, headers: [["x-thread", "alive"]], body: null },
  });
});
