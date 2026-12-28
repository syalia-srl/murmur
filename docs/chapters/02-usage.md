# User guide

## Live notes

A click handler calls start() on the instance from Murmur.create(). An optional prepare() downloads the model without opening a microphone. The host calls on("update", callback) and retains the returned unsubscribe function. Each callback receives the entire text. The application replaces only the range that belongs to the current take and preserves manual edits.

The confirmed prefix grows monotonically. A correction worker can still revise the refined span. The draft can end in a partial word. Each word has text, state and times in seconds. The host waits for stop() and checks complete and processedSeconds before it accepts the final text. A call to cancel() discards the take. A call to destroy() releases the instance.

## Owned inputs

A host that calls start(stream) keeps control of the tracks. A host that calls transcribe(file) supplies a browser-decodable recording. A PCM producer calls stream({sampleRate: 48000}), awaits push(block) for each mono Float32Array and awaits finish() at the end. The sample rate describes the original input. Each instance handles one take at a time.

## Accuracy and latency

Microphone, MediaStream and PCM sessions default to Realtime. Files default to Batch. An explicit mode applies to all inputs.

The call `Murmur.create({ mode: "realtime", finishBudgetMs: 2000 })` allows two seconds for optional corrections after Stop. The default budget is 3000 ms. An integer from 0 to 3000 controls the wait. Zero skips further waiting. The decoder always finishes the captured audio even if recognition outlasts the budget. Realtime displays a draft and prioritizes the last pending phrase when time allows.

The call `Murmur.create({ mode: "batch" })` processes complete phrases with context. Batch accepts no finish budget. Files skip live decoding. Microphone and PCM sessions encrypt temporary chunks in IndexedDB until the take closes. A storage failure rejects the take. Batch updates report progress between 0 and 1 and estimate remainingMs once the worker has processed audio. The separate coverage field measures optional second passes and stays at zero in Batch.

The languages array restricts decoding to es or en when the speaker uses one language. The vocabulary.words list favors likely terms during decoding. The vocabulary.replacements map enforces whole phrases before confirmation. The playground measures word error rate only when the speaker supplies a reference.
