# Third-party notices

This package includes code copied from third-party MIT-licensed projects.

- **WeChat transport — `src/weixin/weixin-api.mjs`**
  copied from `@xmanrui/dsh-im` v5.14.1 (`src/channels/weixin/weixin-api.mjs`).
  MIT License © 2026 xmanrui. See `vendor/LICENSE-dsh-im`.
  The import of `fetchImageBuffer` points at this package's small local implementation (`src/weixin/weixin-image.mjs`); the rest of dsh-im is not used.
- **QR rendering — `vendor/node_modules/qrcode`**
  `qrcode` 1.5.4, MIT. License: `vendor/node_modules/qrcode/license`.
- **PNG encoder used by qrcode — `vendor/node_modules/pngjs`**
  MIT. License: `vendor/node_modules/pngjs/LICENSE`.
- **QR graph — `vendor/node_modules/dijkstrajs`**
  MIT. License: `vendor/node_modules/dijkstrajs/LICENSE.md`.

These are vendored so the plugin works without dsh-im or extra profile dependencies.
