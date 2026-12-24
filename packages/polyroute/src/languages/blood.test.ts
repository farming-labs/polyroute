import { expect, it } from "vitest";
import { readNamespace, readPackageName } from "./blood.js";

it("reads the package name from a manifest", () => {
  expect(readPackageName('Package { name: "greet" }', "route.blood")).toBe("greet");
  expect(
    readPackageName(
      '// Package { name: "old" }\nPackage {\n    name: "ui.app" // "x"\n    deps: [Dep { name: "polyroute" }]\n}\n',
      "route.blood",
    ),
  ).toBe("ui.app");
});

it("refuses a manifest without a name, or with one polyroute uses", () => {
  expect(() => readPackageName("Package { caps: [] }", "api/route.blood")).toThrow(
    "next to `api/route.blood` names no package",
  );
  for (const name of ["polyroute", "polyroute_entry"]) {
    expect(() => readPackageName(`Package { name: "${name}" }`, "route.blood")).toThrow(
      `names its package \`${name}\`, which polyroute uses itself`,
    );
  }
});

it("reads a route's namespace", () => {
  expect(readNamespace("namespace shop.cart\n\npub fn handle() {}")).toBe("shop.cart");
  expect(readNamespace("/// Docs.\nnamespace shop;\n")).toBe("shop");
  expect(readNamespace("// namespace old\npub fn handle() {}")).toBeUndefined();
});
