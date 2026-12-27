# User guide

## Live notes

A click handler calls start() on the instance from Murmur.create(). An optional prepare() downloads the model without opening a microphone. The host calls on("update", callback) and retains the returned unsubscribe function. Each callback receives the entire text. The application replaces only the range that belongs to the current take and preserves manual edits.

The confirmed prefix grows monotonically. A correction worker can still revise the refined span. The draft can end in a partial word. Each word has text, state and times in seconds. The host waits for stop() and checks complete and processedSeconds before it accepts the final text. A call to cancel() discards the take. A call to destroy() releases the instance.

## Owned inputs

A host that calls start(stream) keeps control of the tracks. A host that calls transcribe(file) supplies a browser-decodable recording. A PCM producer calls stream({sampleRate: 48000}), awaits push(block) for each mono Float32Array and awaits finish() at the end. The sample rate describes the original input. Each instance handles one take at a time.

## Accuracy and latency

Background reviews segments while the live decoder runs. A missed deadline can reduce coverage. Instant skips correction. Periodic refreshes the open sentence internally. Its coverage counts overlapping review intervals once. Polish stores the take locally for a later pass. A browser that denies temporary storage can reject Polish. The host can choose Instant before it retries.

The languages array restricts decoding to es or en when the speaker uses one language. The vocabulary.words list favors likely terms during decoding. The vocabulary.replacements map enforces whole phrases before confirmation. The playground measures word error rate only when the speaker supplies a reference.
