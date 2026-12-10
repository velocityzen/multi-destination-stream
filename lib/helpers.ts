import { Writable, Readable, Stream } from "node:stream";

export function isReadable(stream: Writable | Readable): stream is Readable {
  return stream instanceof Readable;
}

export function isNodeStream(obj: unknown): obj is Stream {
  return obj instanceof Stream;
}

export function isIterable(obj: unknown, isAsync = false): boolean {
  if (!obj || typeof obj !== "object") {
    return false;
  }

  return isAsync ? Symbol.asyncIterator in obj : Symbol.iterator in obj;
}

export function conformData<I>(
  stream: Writable,
  data: I,
  encoding: BufferEncoding,
) {
  if (stream.writableObjectMode) {
    return data;
  }

  return Buffer.from(String(data), encoding);
}
