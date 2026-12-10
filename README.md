# multi-destination-stream

[![NPM Version](https://img.shields.io/npm/v/multi-destination-stream.svg?style=flat-square)](https://www.npmjs.com/package/multi-destination-stream)
[![NPM Downloads](https://img.shields.io/npm/dt/multi-destination-stream.svg?style=flat-square)](https://www.npmjs.com/package/multi-destination-stream)

A Duplex stream that routes each chunk to a destination stream chosen by the chunk's id, and merges what those destinations output.

# Install

`npm i multi-destination-stream`

Node 22 or later. The package ships CommonJS and ESM builds.

# Usage

Split numbers into one file per number:

```ts
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createMultiDestinationStream } from "multi-destination-stream";

const stream = createMultiDestinationStream<number>({
  writableObjectMode: true,
  getDestinationId: (n) => String(n),
  // called once per id, with the first chunk for it
  createNewDestination: (_n, id) => createWriteStream(`./${id}.txt`),
});

await pipeline(Readable.from([1, 1, 2, 2, 1]), stream);
// ./1.txt is "111" and ./2.txt is "22", flushed and closed
```

Count chunks per id with Duplex destinations, and collect their output:

```ts
import { Duplex, Readable } from "node:stream";
import {
  createMultiDestinationStream,
  pipelineWithOutput,
} from "multi-destination-stream";

function counter(id: string): Duplex {
  let count = 0;
  const destination = new Duplex({
    objectMode: true,
    write(_chunk, _encoding, callback) {
      count += 1;
      callback();
    },
    final(callback) {
      destination.push({ id, count });
      destination.push(null);
      callback();
    },
    read() {},
  });
  return destination;
}

const stream = createMultiDestinationStream<
  string,
  { id: string; count: number }
>({
  objectMode: true,
  getDestinationId: (word) => word,
  createNewDestination: (_word, id) => counter(id),
});

const counts = await pipelineWithOutput<{ id: string; count: number }>(
  Readable.from(["a", "b", "a"]),
  stream,
);
// [{ id: "a", count: 2 }, { id: "b", count: 1 }], in the order the destinations output them
```

# API

### `createMultiDestinationStream<I, O, ID>(options): Duplex`

Returns a `Duplex`. Its writable side takes chunks of type `I`; its readable side outputs what its Duplex destinations output.

The generics:

- `I`: the input chunk type.
- `O`: the destinations' output type. The returned stream is a plain `Duplex`, so annotate what you read from it (`pipelineWithOutput<O>`, `stream as AsyncIterable<O>`).
- `ID`: the id type, a `string`.

#### Options

- **`getDestinationId: (data: I) => ID`**: the id of the destination a chunk goes to. Any string is an id, `"__proto__"` and `"constructor"` included.
- **`createNewDestination: (data: I, id: ID) => Destination | PromiseLike<Destination>`**: creates the destination for an id, given the first chunk for it. Called once per id. `Destination` is `Writable | Duplex`.
- Any other `Duplex` option, such as `objectMode`, `writableObjectMode`, `highWaterMark` or `signal`. The stream implements `write`, `writev`, `final`, `read`, `destroy`, `construct` and `allowHalfOpen` itself, and ignores them.

#### Chunks

- Object-mode destinations get each chunk as it is.
- Byte-mode destinations get strings, `Buffer`s and `Uint8Array`s as they are, and numbers, bigints and booleans as text. Any other value fails the stream with a `TypeError`.
- A string goes on with the encoding it was written with. In byte mode a string written without one takes the stream's `defaultEncoding`. In object mode it takes the destination's own, because Node doesn't apply an object-mode stream's `defaultEncoding`. The text of a number, bigint or boolean goes on the same way.

#### Completion

- When the input ends, every destination is ended, and the writable side finishes once all of them have finished. `pipeline(source, stream)` resolves after every destination has flushed.
- The readable side ends once the input has ended and every Duplex destination has ended its output. With no Duplex destinations, or no input, it ends right after the input.

#### Backpressure

- A chunk is accepted once its destination has buffered it, so destinations work in parallel. When a destination's buffer reaches its `highWaterMark`, the stream accepts nothing more until that destination drains.
- A Duplex destination is paused while the stream's output buffer is full, so read the output (pipe it on, or use `pipelineWithOutput`), or Duplex destinations stall once their buffers fill.

#### Errors

The first error destroys the stream and every destination: an error from a destination, a destination closed before the input ends, a throwing `getDestinationId`, a throwing or rejecting `createNewDestination`, or a chunk a byte-mode destination can't take. A destination created after the stream was destroyed is destroyed right away.

When `getDestinationId` or `createNewDestination` fails, no later chunk is routed. A destination's own error arrives once that destination reports it, so by then other destinations, and the failing one's buffer, may hold later chunks.

Destinations stay open until the input ends, one per id. With many ids, mind open file descriptors.

### `pipelineWithOutput<O>(source, ...stages, options?): Promise<O[]>`

Works as [`pipeline`](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-options) from `node:stream/promises`, and resolves with every chunk the last stage outputs, in order. A stage is a Duplex or Transform stream, an async generator function or a web `TransformStream`. The last argument is taken as `pipeline`'s options when it's a plain object, such as `{ signal }`.

# Upgrading from 1.x

- Use Node 22 or later.
- Import the package by name. Paths inside it, such as `multi-destination-stream/build/index.js`, no longer resolve.
- Handle errors. 1.x swallowed them outside `pipeline()`; now an error with no `'error'` listener is an uncaught exception.
- Stop passing `write`, `writev`, `final`, `read`, `destroy`, `construct` or `allowHalfOpen` in the options: the stream ignores them, and the types no longer accept them.
- Write only strings, `Buffer`s, `Uint8Array`s, numbers, bigints and booleans to byte-mode destinations. Anything else fails the stream with a `TypeError`.

Completion, backpressure and errors changed too; the sections above describe how they work now.

# Development

- `npm test` runs everything; `npm run test:unit` runs the unit tests and `npm run test:props` the [Hegel](https://github.com/hegeldev/hegel) property tests.
- `npm run bench` builds the package and times routing against a hand-written router (`-- --quick` for a fast look, `--filter <regex>`, `--save <file>` and `--compare <file>` to track changes).
- The property tests use Hegel's derandomized `ci` profile on CI. A nightly workflow runs them with 2000 random cases each (`PROPERTY_TESTS=nightly`).

### Releasing

1. Write the notes for the release in `RELEASE.md` and commit them. They become the GitHub release's notes, so write them for users: what changed, and what to do about it.
2. Run `npm run release` on `main`. It runs the tests, lint, build and package checks. Then [release-it](https://github.com/release-it/release-it) asks for the version, commits and tags it, pushes, publishes to npm and creates the GitHub release.

- The release stops before changing anything when `RELEASE.md` is missing, empty or unchanged since the last tag, or when the branch isn't `main`.
- With a `GITHUB_TOKEN` that has `repo` scope, the GitHub release is created through the API (`GITHUB_TOKEN=$(gh auth token) npm run release` uses the GitHub CLI's token). Without one, release-it opens GitHub's new-release page with the notes filled in.
- `npx release-it --dry-run` previews the version, the changelog and the notes without changing anything or running the checks.

# License

[MIT](LICENSE)
