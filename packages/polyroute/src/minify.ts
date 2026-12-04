import { minify } from "oxc-minify";
import { PolyrouteError } from "./errors.js";

/**
 * Minifies a route's bindings for `vite build`, with the options jco's own
 * `minify` uses. Function and class names stay, so jco's errors and resource
 * classes keep theirs in messages and stack traces.
 */
export async function minifyBindings(bindings: string, label: string): Promise<string> {
  const result = await minify("bindings.js", bindings, {
    module: true,
    compress: { target: "es2019" },
    mangle: { keepNames: true },
  });
  if (result.errors.length > 0) {
    throw new PolyrouteError(
      "BUILD_FAILED",
      `polyroute couldn't minify the bindings of \`${label}\`: ${result.errors.map((error) => error.message).join("\n")}`,
    );
  }
  return result.code;
}
