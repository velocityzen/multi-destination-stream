The stream now does what 1.x promised:

- byte mode works
- `pipeline()` waits for every destination
- errors and backpressure behave as they do for any Node stream
- destinations work in parallel

Some of this breaks compatibility. The breaking changes come first.

## Breaking changes

- **Node 22 or later.**
- **Imports:** the package has an `exports` map, with CommonJS and ESM builds. Import it by name; paths inside the package, such as `multi-destination-stream/build/index.js`, no longer resolve.
- **Errors:** 1.x listened for its own `'error'` event, so outside `pipeline()` an error went unnoticed. Now an error with no listener is an uncaught exception, as with any stream. Use `pipeline()` or listen for `'error'`.
- **Write acceptance:** a chunk is accepted once its destination has buffered it, not once the destination has processed it. Each destination holds at most its `highWaterMark`. A destination's own error may arrive after later chunks have reached other destinations.
- **`pipeline()` timing:** it resolves only after every destination has flushed, and rejects if a destination fails to flush.
- **Byte-mode destinations:** they take strings, `Buffer`s, `Uint8Array`s, numbers, bigints and booleans. Any other value fails the stream with a `TypeError`; it used to arrive as `"[object Object]"`.
- **Options:** the stream implements `write`, `writev`, `final`, `read`, `destroy`, `construct` and `allowHalfOpen` itself. `MultiDestinationStreamOptions` leaves them out, and they're ignored if passed.
- **`pipelineWithOutput` options:** it takes its last argument as options only when that argument is a plain object, such as `{ signal }`.

## Fixes

- **Byte mode:** every chunk used to fail with "Unknown encoding: buffer".
- **Ids:** any string is an id, including `__proto__`, `constructor` and `toString`.
- **End of output:**
  - The output ends on empty input.
  - One Duplex destination ending no longer ends the output for the others.
- **Unbounded buffering:** Duplex destinations pause while the stream's output buffer is full, so output no longer piles up in memory.
- **Late destinations:** a destination created after the stream is destroyed is destroyed too, instead of being left open.
- **Routing after a failure:** nothing is routed after `getDestinationId` or `createNewDestination` fails.
- **Sync `createNewDestination`:** it can return a destination as well as a promise of one. Returning a destination used to crash.
- **`pipelineWithOutput`:**
  - It resolves on empty input.
  - It takes web `TransformStream`s as stages; a final `TransformStream` used to be mistaken for options.

## Performance

In the benchmarks, with 10 destinations that each answer on the next turn or after a 1 ms timer, routing takes an eighth to a tenth of the time it took when writing to one destination at a time. The stream allocates about 55 bytes per chunk. `npm run bench` compares it with hand-written routers.

## Tests

- Unit tests run on Vitest, at 100% coverage.
- [Hegel](https://github.com/hegeldev/hegel) property tests check routing, byte mode, failures, backpressure and the stream's lifecycle against a model.
- CI runs on Node 22, 24 and 26.
