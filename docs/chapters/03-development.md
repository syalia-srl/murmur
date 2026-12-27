# Developer guide

## Private build

The build uses Linux x86-64, Python 3.12, Node 22, Rust 1.96.0 with rust-docs and wasm32-unknown-unknown, and Cargo 1.96.0. The engine README identifies the pinned model revision and the two compressed files. The MURMUR_ASSETS environment variable names their directory. The command `make package` checks both hashes, builds both WASM variants and stages a private distribution in dist. The source archive includes the application and build inputs. Its build needs the same external tools and verified model files.

The command `python3 -m http.server 8000 --bind 127.0.0.1 --directory dist` serves the private playground. A browser can open http://127.0.0.1:8000/host.html for an independent example. The device.html page accepts a consented local file on a secure origin. It reports timing and error counts without submitting data. The onset estimate uses a first-channel amplitude threshold of 0.02. A reviewer checks the actual onset and sustained speech intervals before comparing device thresholds.

## Checks and promotion

The command `make affected` selects changed suites against origin/main. The BASE variable can identify another base. The command `make test` runs the fast suites. Both commands require uv and rift 0.8.1. The command `make book` renders the site and PDF with Scriptorium.

The command `npm ci` installs the browser driver. The command `npx playwright install --with-deps chromium firefox webkit` provisions browsers on Ubuntu 24.04. The release suite also needs FFmpeg 6.1 with Flite and eSpeak NG 1.51. The CI runs `scripts/preflight.sh` to exercise Flite, the Spanish voice and every browser before the release suite. The command `make release-test` rebuilds the package and exercises synthetic speech. Those checks cannot establish mobile performance or real speech accuracy.

A reviewer compares matched recordings on physical Android Chrome, iOS Safari and the target WebView. The device evaluation plan includes ten-minute trials, three warm repetitions, randomized strategy order, consented cohorts and thresholds. The reviewer records device, OS, browser, digest, cold preparation, memory and errors separately. The score divides total edits by total reference words. Term recall uses matched occurrences divided by reference occurrences. Each report counts false insertions separately.

The version directory contains the same files as the ZIP. The release page expects versioned Pages assets and a GitHub Release download. A maintainer must verify the final destination, notices, rights, matching source and historical privacy before approval. The CI jobs never publish. A failed anonymous verification leaves the previous demo in place.
