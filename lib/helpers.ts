import type { Writable } from "node:stream";

/**
 * The chunk to write to a destination. Object-mode destinations get the chunk
 * as it is. Byte-mode destinations take strings, Buffers and Uint8Arrays as
 * they are, and numbers, bigints and booleans as strings; anything else is a
 * `TypeError`, because `String()` would turn it into "[object Object]".
 */
export function toDestinationChunk(
  destination: Writable,
  data: unknown,
): unknown {
  if (destination.writableObjectMode) {
    return data;
  }

  if (typeof data === "string" || data instanceof Uint8Array) {
    return data;
  }

  if (
    typeof data === "number" ||
    typeof data === "bigint" ||
    typeof data === "boolean"
  ) {
    return String(data);
  }

  throw new TypeError(
    `A byte-mode destination takes a string, Buffer, Uint8Array, number, bigint or boolean, not ${describe(data)}`,
  );
}

/**
 * Whether a value is a plain object: an object literal or `Object.create(null)`.
 */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function describe(value: unknown): string {
  if (value === null) {
    return "null";
  }

  if (typeof value === "object") {
    const name = (value as { constructor?: { name?: unknown } }).constructor
      ?.name;
    if (typeof name !== "string" || name === "") {
      return "an object";
    }
    return /^[aeiou]/i.test(name) ? `an ${name}` : `a ${name}`;
  }

  return typeof value;
}
