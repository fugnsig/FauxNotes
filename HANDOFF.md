# Handoff (2026-12-17)

All of this is written; Python tests, ruff, mypy, eslint and JS tests pass. Not tried on a real tablet.

- Share (⋯ menu): share sheet with the note PDF; "Ready to share" second tap when the tap window expires; blob download as fallback.
- Local HTTPS on the same port (pennotes/tls.py, name-constrained CA in tls/). Tablets auto-switch to https://<LAN IP>:port once they trust the CA.
- Developer mode (Settings checkbox): logs/fauxnotes.log gets requests, TLS handshake failures, and browser-side errors (POST /api/debug/log).

Next, in order:
1. User: restart FauxNotes, turn on Developer mode, retry on the tablet (https://192.168.1.103:8008), then read logs/fauxnotes.log to find why the tablet shows offline on https (the server closes its connections; PC clients work fine).

Fixed: colouring in no longer snaps to a square (detectShape rejects strokes much longer than their outline).
