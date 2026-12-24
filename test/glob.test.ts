import { expect, test } from "bun:test";
import { matcher } from "../src/glob.ts";

test.each([
  ["**/package.json", "package.json", true],
  ["**/package.json", "a/b/package.json", true],
  ["**/package.json", "a/xpackage.json", false],
  ["src/**", "src/.hidden/a.ts", true],
  ["src/*.ts", "src/a/b.ts", false],
  ["**/{jest,vite}.config*", "app/vite.config.ts", true],
  ["**/{.npmrc,.nvmrc}", "xnpmrc", false],
  ["routes/[slug].tsx", "routes/[slug].tsx", true],
])("%s on %s: %p", (glob, path, expected) => {
  expect(matcher([glob])(path)).toBe(expected);
});

test("an exclusion wins, and works without an inclusion", () => {
  expect(matcher(["src/**", "!**/*.md"])("src/a.md")).toBe(false);
  expect(matcher(["!docs/**"])("src/a.ts")).toBe(true);
});
