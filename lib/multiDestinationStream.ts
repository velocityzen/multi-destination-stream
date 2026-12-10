import {
  Duplex,
  DuplexOptions,
  Readable,
  Writable,
  finished,
} from "node:stream";

import { toDestinationChunk } from "./helpers.js";

type StreamDefaultDataType = string | Buffer | Uint8Array;

/**
 * A destination: a Writable, or a Duplex whose output is merged into the
 * stream's own output.
 */
export type Destination = Writable | Duplex;

/**
 * The Duplex options the stream implements itself. They are left out of
 * `MultiDestinationStreamOptions` and ignored if passed anyway.
 */
export type MultiDestinationStreamOwnOptions =
  | "allowHalfOpen"
  | "construct"
  | "destroy"
  | "final"
  | "read"
  | "write"
  | "writev";

const OWN_OPTIONS: readonly MultiDestinationStreamOwnOptions[] = [
  "allowHalfOpen",
  "construct",
  "destroy",
  "final",
  "read",
  "write",
  "writev",
];

export interface MultiDestinationStreamOptions<
  I = StreamDefaultDataType,
  ID extends string = string,
> extends Omit<DuplexOptions, MultiDestinationStreamOwnOptions> {
  /** The id of the destination a chunk goes to. */
  getDestinationId: (data: I) => ID;
  /**
   * Creates the destination for an id, given the first chunk for it. Called
   * once per id.
   */
  createNewDestination: (
    data: I,
    id: ID,
  ) => Destination | PromiseLike<Destination>;
}

/**
 * Creates a Duplex that writes each chunk to the destination for its id, and
 * outputs what its Duplex destinations output.
 *
 * `O` types the destinations' output inside the stream. The returned stream is
 * a plain `Duplex`: Node's stream types can't carry an object-mode output type
 * and still pass as a `pipeline` stage.
 */
export function createMultiDestinationStream<
  I = StreamDefaultDataType,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  O = StreamDefaultDataType,
  ID extends string = string,
>({
  getDestinationId,
  createNewDestination,
  ...options
}: MultiDestinationStreamOptions<I, ID>): Duplex {
  const destinations = new Map<string, Destination>();
  // readable destinations whose output hasn't ended yet
  const reading = new Set<Readable>();
  // readable destinations paused because the output buffer is full
  const paused = new Set<Readable>();
  let inputFinished = false;
  let outputEnded = false;

  const duplexOptions: DuplexOptions = { ...options };
  for (const option of OWN_OPTIONS) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete duplexOptions[option];
  }

  const stream = new Duplex({
    ...duplexOptions,
    allowHalfOpen: true,

    write(data: I, encoding, callback) {
      // After a write fails synchronously, Node goes on writing the buffered
      // chunks until the error destroys the stream on the next tick. Route
      // none of them.
      if (stream.errored) {
        callback(stream.errored);
        return;
      }

      let id: ID;
      let destination: Destination | PromiseLike<Destination> | undefined;

      try {
        id = getDestinationId(data);
        destination = destinations.get(id);
        if (destination) {
          writeTo(destination, data, encoding, callback);
          return;
        }

        destination = createNewDestination(data, id);
      } catch (error) {
        callback(toError(error));
        return;
      }

      if (isPromiseLike(destination)) {
        addWhenCreated(id, destination, data, encoding, callback);
      } else {
        addAndWrite(id, destination, data, encoding, callback);
      }
    },

    final(callback) {
      let pending = destinations.size + 1;
      let failed = false;

      const done = (error?: Error | null) => {
        if (failed) {
          return;
        }

        if (error) {
          failed = true;
          callback(error);
          return;
        }

        pending -= 1;
        if (pending === 0) {
          inputFinished = true;
          callback();
          endOutputWhenDone();
        }
      };

      for (const destination of destinations.values()) {
        finished(destination, { readable: false }, done);
        destination.end();
      }

      done();
    },

    read() {
      for (const destination of paused) {
        destination.resume();
      }
      paused.clear();
    },

    destroy(error, callback) {
      for (const destination of destinations.values()) {
        destination.destroy();
      }
      destinations.clear();
      reading.clear();
      paused.clear();
      callback(error);
    },
  });

  // Kept out of write: a closure there would make V8 allocate a context for
  // write's variables on every chunk.
  function addWhenCreated(
    id: string,
    creating: PromiseLike<Destination>,
    data: I,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    creating.then(
      (created) => {
        addAndWrite(id, created, data, encoding, callback);
      },
      (error: unknown) => {
        callback(toError(error));
      },
    );
  }

  function addAndWrite(
    id: string,
    destination: Destination,
    data: I,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    // created after a destroy: nothing will end it, so destroy it now
    if (stream.destroyed) {
      destination.destroy();
      callback();
      return;
    }

    destinations.set(id, destination);
    destination.on("error", (error) => stream.destroy(error));

    if (destination instanceof Readable && destination.readable) {
      readFrom(destination);
    }

    writeTo(destination, data, encoding, callback);
  }

  function readFrom(destination: Readable) {
    reading.add(destination);

    destination.on("data", (chunk: O) => {
      if (!stream.push(chunk)) {
        destination.pause();
        paused.add(destination);
      }
    });

    finished(destination, { writable: false }, (error) => {
      if (error) {
        stream.destroy(error);
        return;
      }

      reading.delete(destination);
      paused.delete(destination);
      endOutputWhenDone();
    });
  }

  // The next chunk is accepted once the destination has buffered this one,
  // or once it drains when its buffer is full, so destinations work in
  // parallel and each holds at most its highWaterMark. A write that fails
  // later reaches the stream through the destination's 'error' event; a write
  // to a destination destroyed without an error returns false and finds it
  // closed below. Writes take no callback, which spares Node a tick per write.
  function writeTo(
    destination: Destination,
    data: I,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    let accepted: boolean;
    try {
      const chunk = toDestinationChunk(destination, data);
      // object-mode streams pass "buffer" or the default encoding through
      // with any chunk; only a string's own encoding means anything here
      accepted =
        typeof chunk === "string" && Buffer.isEncoding(encoding)
          ? destination.write(chunk, encoding)
          : destination.write(chunk);
    } catch (error) {
      // toDestinationChunk refused the chunk, or the destination's write
      // threw
      callback(toError(error));
      return;
    }

    if (accepted) {
      callback();
    } else {
      waitForDrain(destination, callback);
    }
  }

  // Kept out of writeTo for the same reason as addWhenCreated.
  function waitForDrain(
    destination: Destination,
    callback: (error?: Error | null) => void,
  ) {
    const onDrain = () => {
      stopWaiting();
      callback();
    };
    // the destination failed or was destroyed before it drained; one ended
    // by someone else has still processed the chunk
    const stopWaiting = finished(destination, { readable: false }, (error) => {
      destination.off("drain", onDrain);
      stopWaiting();
      callback(error);
    });
    destination.once("drain", onDrain);
  }

  // the output ends once every destination has finished and every readable
  // one has ended
  function endOutputWhenDone() {
    if (inputFinished && reading.size === 0 && !outputEnded) {
      outputEnded = true;
      stream.push(null);
    }
  }

  return stream;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as Partial<PromiseLike<T>> | null)?.then === "function";
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
