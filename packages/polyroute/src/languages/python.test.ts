import { describe, expect, it } from "vitest";
import {
  PYTHON_SENT_BYTES_PER_INSTANCE,
  pythonSentBytesPerInstance,
  sendsRequests,
} from "./python.js";

describe("sendsRequests", () => {
  it("finds the imports that need `wasi:http/outgoing-handler`", () => {
    for (const source of [
      "from polyroute_fetch import fetch\n",
      "import poll_loop\n",
      "from poll_loop import PollLoop, Stream\n",
      "from wit_world.imports import outgoing_handler\n",
      "import wit_world.imports.outgoing_handler as handler\n",
      "from wit.imports.wasi.http_v0_2 import outgoing_handler\n",
      "async def GET(request):\n    from polyroute_fetch import fetch\n",
    ]) {
      expect(sendsRequests(source), source).toBe(true);
    }
  });

  it("ignores routes that don't send requests", () => {
    for (const source of [
      "from polyroute import Request, Response\n",
      "import polyroute_fetcher\n",
      "# Call polyroute_fetch from here later.\n",
      "x = 'import poll_loop'\n",
    ]) {
      expect(sendsRequests(source), source).toBe(false);
    }
  });
});

describe("pythonSentBytesPerInstance", () => {
  // componentize-py#262, in 0.26.0, frees the `bytes` buffers 0.25 leaks.
  it.each(["componentize-py 0.26.0\n", "componentize-py 0.27.1\n", "componentize-py 1.0.0\n"])(
    "keeps instances that %j builds",
    (version) => {
      expect(pythonSentBytesPerInstance(version)).toBeUndefined();
    },
  );

  it.each([
    "componentize-py 0.25.1\n",
    // The canary build reports the previous minor version.
    "componentize-py 0.25.0\n",
    "componentize-py 0.13.4\n",
  ])("replaces instances that %j builds after 32 MiB", (version) => {
    expect(pythonSentBytesPerInstance(version)).toBe(PYTHON_SENT_BYTES_PER_INSTANCE);
  });

  it.each(["", "componentize-py\n", "error: unrecognized option\n", "componentize-py v0.26\n"])(
    "keeps the limit when it can't read %j",
    (version) => {
      expect(pythonSentBytesPerInstance(version)).toBe(PYTHON_SENT_BYTES_PER_INSTANCE);
    },
  );
});
