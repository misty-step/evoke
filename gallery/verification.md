# Foundations verification

Evidence gathered on 2026-12-05 in Boat. The Worker and CLI exercised in the walkthrough are from `0888743e988d6135054625c1ce9464ac7066215a`.

## Public website and brand

Headed Google Chrome loaded the public home page and the candidate's Worker-served `site/`. At 1440 × 900 and 390 × 844, the candidate had no horizontal overflow or console errors in system, light, and dark modes with both motion preferences. The site served its mark, tokens, fonts, and scripts from its own origin under the Worker's CSP. External navigation links used a new tab with `noopener noreferrer`. The public home page, `/llms.txt`, and `/index.md` each returned HTTP 200 over HTTPS.

[Desktop capture](screens/home-desktop.png) · [Phone capture](screens/home-phone.png) · [Public site](https://evoke.mistystep.io/)

## Health and observability

The candidate Wrangler Worker answered both health routes with HTTP 200 and this D1-backed result:

```json
{"status":"ok","service":"evoke","environment":"local-proof","release":"0888743e988d6135054625c1ce9464ac7066215a","d1":"ok"}
```

The Worker configuration enables logs and sampled traces. The [Worker tests](../test/worker.test.mjs) exercise the public health handlers and degraded D1. The [Sentry tests](../test/sentry.test.mjs) verify the optional error envelope with a mocked receiver. The public deployment returned HTTP 200 on `/healthz`. The candidate canary used local Wrangler and D1.

## Headless CLI and Record

`npm test` passed 142 tests. `npm run smoke` passed 31 checks against Wrangler's Worker and D1. The cost summary in the walkthrough uses two sample rows recorded through the CLI. The live GitHub audit read seven default branches and recorded one snapshot in local D1. It reported 49 `UNWIRED` cells from the default branches at capture time. The TryJuice test exercises a mocked list response and verifies the HTTP method is GET.

[CLI tests](../test/cost.test.mjs) · [Audit tests](../test/foundations.test.mjs) · [Walkthrough](walkthrough.mp4)

## Gallery and video

The [gallery](index.html) shows the desktop and phone captures and a 44-second recording of the terminal and headed Chrome. `ffprobe` identified an H.264 stream in the MP4, with the index before the media data for fast start. The [manifest](manifest.json) records the source commit, dimensions, and SHA-256 hashes. `mirari gallery render` generated the index and `mirari gallery check` validated the media.

## Secret hygiene

Gitleaks scanned the available Git history. Its four matches were synthetic tokens and private-key markers in the existing [installer fixture](../test/install-mac-sync.test.mjs) and [scrubber fixtures](../test/scrub.test.mjs). Worker credentials arrive through runtime bindings and the walkthrough uses disposable local credentials. The [scrubber tests](../test/scrub.test.mjs) exercise token and key redaction.

## Receipt format

The receipts use Mirari's supported v1 schema for compatibility with Overmind's direct GitHub reader. Evoke's audit also accepts v2 receipts emitted by the pinned Mirari CLI.
