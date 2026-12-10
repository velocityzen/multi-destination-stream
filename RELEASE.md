# Changes since 1.0.1

The stream now does what 1.x promised. Byte mode works, `pipeline()` waits for every destination, and destinations work in parallel. Errors and backpressure behave as they do for any Node stream. Some of this breaks compatibility, so upgrade with the list below.

## ⚠️ Breaking Changes

- **Node 22 or later**: the package now declares `engines.node` `>=22`.
- **Import by package name only**: the package has an `exports` map, so paths inside it, such as `multi-destination-stream/build/index.js`, no longer resolve.
- **Errors are no longer swallowed**: 1.x listened for its own `'error'` event, so outside `pipeline()` failures went unnoticed. Now an error with no listener is an uncaught exception, as with any stream. Use `pipeline()` or listen for `'error'`.
- **Chunks are accepted once buffered**: the stream takes the next chunk as soon as the destination has buffered this one, rather than waiting for the destination to process it. When a destination fails on its own, later chunks may already have reached other destinations.
- **Byte-mode destinations refuse objects**: they take strings, `Buffer`s, `Uint8Array`s, numbers, bigints and booleans. Any other value fails the stream with a `TypeError`; before, it arrived as `"[object Object]"`.
- **Options the stream owns are ignored**: the stream implements `write`, `writev`, `final`, `read`, `destroy`, `construct` and `allowHalfOpen` itself. The options type no longer accepts them.
- **`pipelineWithOutput` options must be a plain object**: it treats its last argument as options, such as `{ signal }`, only when that argument is a plain object.

## ✨ New Features

- **ES modules**: the package ships ESM and CommonJS builds, each with its own types.
- **Create destinations synchronously**: `createNewDestination` can return a destination as well as a promise of one. Returning a destination directly used to crash the stream.

## 🔧 Improvements

- **Faster routing**: destinations now work in parallel, each holding up to its `highWaterMark`, instead of one write at a time. Compared with one write at a time, the benchmarks show:
  - 62% faster to synchronous destinations
  - 87–90% faster to destinations that answer on the next tick or after a timer
  - 32–34% faster in byte mode
  - 47% faster through Duplex destinations
- **Less memory per chunk**: about 55 bytes instead of 460.
- **Smaller package**: it ships only the build, without the coverage report or config files.
- **Documentation**: the README now has examples that compile. It also explains how chunks, completion, backpressure and errors work, and how to upgrade from 1.x.

## 🐛 Fixes

- Fixed byte mode, where every chunk failed with "Unknown encoding: buffer"
- Ids such as `__proto__`, `constructor` and `toString` now route like any other id
- `pipeline()` now resolves only after every destination has flushed, and rejects if a destination fails to flush
- The output now ends on empty input, so `pipelineWithOutput` no longer hangs
- One Duplex destination ending no longer ends the output for the others
- Output from fast Duplex destinations no longer piles up in memory: they pause while the output buffer is full
- A destination created after the stream was destroyed is now destroyed too, instead of being left open
- Nothing is routed after a failure, whether `getDestinationId` or `createNewDestination` throws or a write fails right away
- `pipelineWithOutput` takes a web `TransformStream` as its last stage instead of mistaking it for options
