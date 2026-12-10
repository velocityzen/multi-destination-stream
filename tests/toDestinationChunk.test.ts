import { PassThrough, Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import { isPlainObject, toDestinationChunk } from "../lib/helpers.js";

const bytes = new PassThrough();
const objects = new PassThrough({ objectMode: true });

describe("toDestinationChunk", () => {
  test("object-mode destinations get the chunk as it is", () => {
    const chunk = { a: 1 };
    expect(toDestinationChunk(objects, chunk)).toBe(chunk);
  });

  test("byte destinations get bytes and strings as they are", () => {
    const buffer = Buffer.from("a");
    const array = new Uint8Array([1, 2]);
    expect(toDestinationChunk(bytes, buffer)).toBe(buffer);
    expect(toDestinationChunk(bytes, array)).toBe(array);
    expect(toDestinationChunk(bytes, "text")).toBe("text");
  });

  test("byte destinations get numbers, bigints and booleans as text", () => {
    expect(toDestinationChunk(bytes, 1.5)).toBe("1.5");
    expect(toDestinationChunk(bytes, 10n)).toBe("10");
    expect(toDestinationChunk(bytes, false)).toBe("false");
  });

  test.each([
    [{}, "an Object"],
    [[1], "an Array"],
    [new Map(), "a Map"],
    [Object.create(null), "an object"],
    [null, "null"],
    [undefined, "undefined"],
    [Symbol("s"), "symbol"],
    [() => 1, "function"],
  ])("byte destinations refuse %o", (value, description) => {
    expect(() => toDestinationChunk(bytes, value)).toThrow(
      new TypeError(
        `A byte-mode destination takes a string, Buffer, Uint8Array, number, bigint or boolean, not ${description}`,
      ),
    );
  });
});

describe("isPlainObject", () => {
  test.each([
    [{}, true],
    [{ signal: undefined }, true],
    [Object.create(null), true],
    [[], false],
    [null, false],
    ["options", false],
    [new PassThrough(), false],
    [new Writable(), false],
    [new TransformStream(), false],
    [
      async function* () {
        yield 1;
      },
      false,
    ],
  ])("%o → %s", (value, expected) => {
    expect(isPlainObject(value)).toBe(expected);
  });
});
