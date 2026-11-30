import { describe, expect, it } from "vitest";
import { STDERR_TAIL_LINES, StderrTail } from "./response.js";

function tail(lines: readonly string[]): string[] {
  const tail = new StderrTail();
  for (const line of lines) tail.push(line);
  return tail.lines();
}

const frames = (count: number) => Array.from({ length: count }, (_, index) => `frame ${index}`);

describe("StderrTail", () => {
  it("keeps the last lines", () => {
    expect(tail(frames(STDERR_TAIL_LINES + 5))).toEqual(frames(STDERR_TAIL_LINES + 5).slice(5));
  });

  it("keeps the start of a Go panic that scrolled out, up to a blank line", () => {
    const report = ["panic: boom [recovered]", "\tpanic: worse", "", "goroutine 1 [running]:"];
    const lines = ["before", ...report, ...frames(STDERR_TAIL_LINES)];
    expect(tail(lines)).toEqual([
      "panic: boom [recovered]",
      "\tpanic: worse",
      "…",
      ...frames(STDERR_TAIL_LINES),
    ]);
  });

  it("doesn't repeat the part of a panic's start still in the tail", () => {
    const report = ["panic: boom", "[signal 0xb]", "", "goroutine 1 [running]:"];
    const lines = [...report, ...frames(STDERR_TAIL_LINES - 3)];
    expect(tail(lines)).toEqual(["panic: boom", ...lines.slice(1)]);
  });

  it("changes nothing when the panic is still in the tail", () => {
    const lines = ["panic: boom", "", ...frames(5)];
    expect(tail(lines)).toEqual(lines);
  });
});
