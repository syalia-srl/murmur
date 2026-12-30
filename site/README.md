# Static playground

Integration copies the root `index.html` and `help.html` beside `murmur/` and includes the same guide in the archive. Both pages embed their styles and fonts. The private playground reads only `./murmur/murmur.js` and its runtime assets. It links to the adjacent `murmur-offline-v0.3.0.zip`. Custom paths change exported HTML only.

After packaging, the following command writes the private page with the measured archive size and digest. The destination directory already contains the archive.

```bash
node site/stage.mjs dist/murmur-offline-v0.3.0.zip dist/index.html private
```

The staging script derives the tag from the ZIP name, counts bytes and hashes the ZIP with SHA-256. It fills `#bundleInfo`, the `#bundle` URL and the generator’s `cdnScript`. The release job can replace the final argument with `release` after approval. That mode also changes the runtime script tag and the default hosting selection. It writes one local file and publishes nothing.

The design pins the CDN to `https://syalia.com/murmur/TAG/murmur.js` and the ZIP to `https://github.com/syalia-srl/murmur/releases/download/TAG/murmur-offline-TAG.zip`. The release process must verify that the tag serves the complete asset tree at that CDN path before deployment. The local example always uses `./murmur/murmur.js`.

The generator lives in the inline script with ID `examples`. The source buttons use `data-type` values `mic`, `file`, `media` and `pcm`. The generated page exposes `listen(stream)` and `read(blocks, sampleRate)` for the two host-driven sources. The other pages bind `#start`, `#stop` or `#audio`. All examples render in `#output`. The playground exposes the latest final snapshot in `#event` and the editable text in `#editor`.

## Public homepage

The Pages build writes the product page and the full playground to separate paths. The homepage loads the SDK only after the visitor chooses an input. The original `#try` and `#embed` bookmarks lead to the corresponding playground sections.

```bash
node site/pages.mjs dist/murmur-offline-v0.3.0.zip dist/pages
```

The deployment copies `dist/pages/index.html` and `dist/pages/playground/index.html` to the Pages root and its `playground/` directory. The guide and versioned SDK stay at their existing paths. The command only writes local files.
