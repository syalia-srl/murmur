# Browser dictation

A host loads murmur.js and creates a recognizer. An agent can drive the same interface as the playground through a browser context. The script reads its own URL for asset resolution. It neither looks up editor controls nor changes the document. An application controls consent, selection, edits and delivery.

## Startup and ownership

The recognizer registers the loader and its cancellation signal before it announces preparation. A synchronous listener can cancel, retry or destroy the instance. The dispatcher stops delivering a superseded state or an event whose session or loader changed during a callback. A cancelled operation cannot announce idle over a newer preparation. When a listener changes state synchronously, later listeners receive the new state and the interrupted operation checks its own session before continuing. A failed take releases its resources and delivers its error before announcing idle. A listener can start a replacement from the error handler. That transition supersedes the old idle notification. Cancellation delivers no error event. The session owns capture cleanup before it awaits permission. It checks the selected track after worklet loading and again before announcing listening. A lost input rejects startup with NO_INPUT. Once capture starts, loss marks the take incomplete and the host can drain it with stop().

## Audio clock

A session resamples mono input to 16 kHz. The microphone uses a worklet. A borrowed stream keeps its tracks. The browser decodes an entire file before streaming chunks to the engine. A PCM producer awaits each push. The queue rejects a backlog over 30 seconds. Realtime keeps bounded correction history. Batch capture stores temporary encrypted IndexedDB chunks. Batch reads overlapping 24-second windows. The demo retains a separate take for replay. Neither long file decoding nor replay has a constant memory guarantee.

## Decoder and revisions

The loader checks the digest of each resource against the script before caching it. Workers and worklets use verified Blob bytes by default. An explicit same-origin workers directory selects direct URLs for restricted policies. The server must serve immutable bytes there because the browser fetches each checked URL again. TinyASR runs single-threaded WASM. A language-conditioned comparison shares multilingual weights. Silero supplies speech detection. The decoder scores hints during search. The SDK applies the longest matching whole phrase before it confirms text.

A channel serializes requests and matches session ID, revision and sample interval. The engine returns absolute word times. Realtime admits one helper job at a time and suppresses optional work above 850 ms of backlog. Stop starts the optional correction budget. The primary decoder drains even if that budget expires. Murmur uses recent costs to prioritize a suffix within the remaining time. If the helper is busy, the drained live worker reviews that suffix concurrently. Late corrections cannot change the final snapshot. The SDK counts the union of review intervals.

Batch sends audio directly to the file decoder. It holds words near each window boundary until the next window provides context. A worker reports phrase updates under the same request identity. Progress measures processed audio and remainingMs estimates the time left. The loader reports asset downloads separately.

The reconciler anchors overlapping words by time and spelling. The final event and resolved promise carry the same snapshot. The complete flag describes capture and decoding alone.

## Scope

Murmur performs local browser dictation. The host owns the editor. Murmur excludes server transcription, automatic edits and learned corrections.
