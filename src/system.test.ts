import { expect, test } from "bun:test";
import { childLimit } from "./system";

const gib = 1024 ** 3;

test("childLimit caps at 12 when CPU and memory are plentiful", () => {
  expect(childLimit(32, 0, 64 * gib)).toBe(12);
});

test("childLimit leaves out CPUs the load average already occupies", () => {
  expect(childLimit(16, 4.2, 64 * gib)).toBe(11);
  expect(childLimit(16, 13, 64 * gib)).toBe(3);
});

test("childLimit runs one child per whole GiB of available memory", () => {
  expect(childLimit(16, 0, 6.9 * gib)).toBe(6);
});

test("childLimit never drops below 1 however busy or short of memory", () => {
  expect(childLimit(4, 30, 64 * gib)).toBe(1);
  expect(childLimit(16, 0, 0.5 * gib)).toBe(1);
});
