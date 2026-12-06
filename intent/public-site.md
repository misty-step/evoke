---
surface: https://evoke.mistystep.io/
covers: [site, DESIGN.md, worker/src/index.mjs]
checks:
  - node --test test/worker.test.mjs
---
# Learn the Evoke workflow from the public site

A visitor can learn how Evoke runs work and files it in the Record. The site provides example CLI output and a short walkthrough, with a text version for headless readers.

## Journey

1. Open the public site at a desktop and a phone width. Read the run and Record workflow and play the demo.
2. Fetch `/index.md`, `/llms.txt`, and `/healthz` for the text documentation and the running release.

## Contracts

- Serve the public site over HTTPS with the brand assets and motion preferences described in [DESIGN.md](../DESIGN.md).
- The health response identifies the service and release and reports degraded Record storage. The page works at both widths without overflow or console failures.
