<div align="center">
  <img src="static/icon.png" width="160" height="160" alt="FauxNotes icon">
  <h1>FauxNotes</h1>
  <p><strong>Handwritten notes on your Android tablet, saved straight to your Windows PC, and readable by AI through MCP.</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Python-3.10%2B-0b1218?style=flat-square&logo=python&logoColor=58f777&labelColor=101a22" alt="Python 3.10+">
    <img src="https://img.shields.io/badge/Dependencies-Zero%20(stdlib%20only)-0b1218?style=flat-square&labelColor=101a22&color=58f777" alt="Zero Dependencies">
    <img src="https://img.shields.io/badge/Platform-Windows%20%2B%20Android-0b1218?style=flat-square&labelColor=101a22&color=2b3842" alt="Windows + Android">
    <img src="https://img.shields.io/badge/MCP-Claude%20Code%20%2F%20Desktop-0b1218?style=flat-square&labelColor=101a22&color=58f777" alt="MCP Ready">
    <img src="https://img.shields.io/badge/License-MIT-0b1218?style=flat-square&labelColor=101a22&color=2b3842" alt="MIT License">
    <a href="https://ko-fi.com/rimjobs"><img src="https://img.shields.io/badge/Support-Ko--fi-0b1218?style=flat-square&logo=ko-fi&logoColor=58f777&labelColor=101a22&color=2b3842" alt="Support on Ko-fi"></a>
  </p>
</div>

---

Nothing is hosted in the cloud and no Android app install is required. A lightweight Python server runs quietly in your Windows system tray, and your tablet opens FauxNotes in its browser over your home Wi-Fi.

```text
  Tablet (Browser)  ──Wi-Fi──►  FauxNotes on your PC  ──►  notes/ folder  ◄──  mcp_server.py  ◄──  Claude
```

## Screenshots

| Note Editor | Library Overview |
|---|---|
| ![FauxNotes Note Editor](docs/screenshot-editor.png) | ![FauxNotes Library Overview](docs/screenshot-library.png) |

## Features

- **Natural, zero-latency pen writing:** Pressure-sensitive ink with a hardware low-latency pipeline (synchronous `desynchronized` front-buffer rendering, `pointerrawupdate` 120-240Hz digitiser input, OS-level Delegated Ink Trail API, 1:1 raw active-pen tracking, O(1) stroke commits, and off-thread async image saving), **fluorescent neon highlighter** (`H`, 6 neon colours with realistic `multiply` ink blending), **in-app rainbow colour wheel** (brightness slider, `#RRGGBB` hex input, and up to 24 saved custom colours with your 4 most recent right in the toolbar), **precision partial-stroke eraser** (with a 1-tap toggle to whole-stroke mode, 3 eraser sizes, and automatic stylus eraser end support), **Lasso select** (`L` to move, recolour, duplicate, or delete strokes), **draw-and-hold shape snapping** (straight lines, circles, ellipses, rectangles), undo/redo, lined/grid/dotted/blank paper, multi-page notebooks with drag/reorder strip, and two-finger pinch-to-zoom.
- **Real-time multi-device live sync:** Native Server-Sent Events stream strokes **as you draw** with a live stylus pointer on connected devices, zero-flicker incremental updates that preserve your local undo stack, optional **Follow mode** to automatically switch pages with your tablet, a per-device deduplicated connected badge (`Live · 2`, so multiple tabs or reloads on the same device count as one), `Last-Event-ID` wake/reconnect recovery, and **automatic stroke-level merging** so concurrent edits on PC and tablet merge cleanly without conflict banners.
- **Device-agnostic responsive UI:** Adapts cleanly across phones (down to 320px), tablets, and desktop monitors with full notch/gesture-bar safe-area support and zero mobile input auto-zoom.
- **Notebooks & pinned notes:** Organise notes into notebooks/folders, pin important notes to the top of your library, and filter by notebook or search across titles, notebooks, and transcriptions.
- **Pen-agnostic palm rejection:** Active stylus hover & cooldown shielding plus contact-area palm filtering keep resting hands from interrupting active pens, passive capacitive styluses, or finger writing.
- **One-click setup & Windows tray icon:** Double-click `Setup.bat` once to add a Desktop shortcut, optional Windows auto-start, and firewall rule. Closing or minimising the launcher keeps FauxNotes running quietly in the system tray with crisp 10-size HiDPI Win32 icons, atomic single-instance launch protection, and an optional **Always start minimised** setting (in the launcher or `start.bat`).
- **Scan-to-connect pairing:** Built-in click-to-zoom QR code dialog and zero-config `http://notes.local:8008` address (with point-and-click port switching in Settings, including port `80` for `http://notes.local`).
- **AI-ready OCR via MCP:** Every page saves both a faithful full-page PNG/PDF and a clean, background-free, whitespace-cropped OCR PNG for vision models, with automatic stale-transcription detection when a note is edited.
- **Offline-first anywhere:** IndexedDB local vault (with automatic 50-note LRU cache pruning) + Service Worker (`/sw.js`) let you browse cached notes, create brand new notes, and write offline away from home Wi-Fi. Everything queues locally (`Queued` badge) and syncs automatically to your PC with stroke-level merging the moment you're back on your home network.
- **Never loses work & clean storage:** Atomic crash-safe file writes on the PC, automatic `.trash/` purge 30 days after a note is deleted + one-click **Empty trash** in Settings, IndexedDB + localStorage safety vault on the tablet, and automatic stroke-level merging if two devices edit the same note simultaneously.
- **Optional Wi-Fi passcode:** Lock access on shared networks with a salted PBKDF2-SHA256 passcode in Settings. Wrong guesses are checked one at a time and slow down with each failure, so short passcodes can't be brute-forced quickly.
- **Zero runtime dependencies:** Web server, MCP server, PDF writer, mDNS responder, QR code generator, desktop launcher, and Windows system tray all run on the Python standard library.

---

## Quick Start

### 1. One-time PC setup

1. Clone or download this repository to a permanent folder (for example `C:\Users\You\Documents\FauxNotes`).
2. Double-click **`Setup.bat`**.
   - Checks that **Python 3.10+** is installed (opens [python.org](https://www.python.org/downloads/) if missing; tick **"Add python.exe to PATH"**).
   - Creates a **FauxNotes** shortcut on your Desktop.
   - Optionally enables **Start with Windows** and adds a Private Wi-Fi **Windows Firewall** rule.
   - Launches FauxNotes and opens it in your browser automatically.

### 2. Open on your Android tablet or phone

1. Make sure your tablet is on the **same Wi-Fi** as your PC.
2. In FauxNotes on your PC, click **Connect tablet** in the top bar.
3. Point your tablet's camera at the **QR code** and tap the link (or type `http://notes.local:8008` in your browser).
4. **Optional (Offline & App Mode):** On mobile/tablet browsers, FauxNotes shows a tailored **Add to Home screen** prompt (Chrome, Firefox, Samsung Internet, Edge, Safari, and more - toggleable in Settings). Tap **Don't remind me** on the banner to hide it for good; it also stops on its own once FauxNotes is installed or opened from the Home screen. On Chromium browsers over plain HTTP LAN, you can optionally enable `chrome://flags/#unsafely-treat-insecure-origin-as-secure` and add your FauxNotes address once so it opens even in Airplane Mode.

### 3. Change the address, port, or passcode

Click the **Settings** gear icon in FauxNotes (or right-click the Windows tray icon -> **Settings (Port & Address)...**):

- Pick **Simple address** (port `80` -> `http://notes.local`), **Standard** (port `8008`), or any custom port (`1`-`65535`) and `.local` name.
- Optionally set a **Wi-Fi passcode** to protect your notes on shared networks.
- Changes save to `settings.json`, switch live without restarting manually, and update the QR code automatically.
- **After a port change**, the desktop window asks to move the Windows Firewall rule to the new port. Click **Yes**, then **Yes** on the Windows permission box, or the tablet can't reach the new port.
- If the tablet still has notes marked **Queued**, let them sync first: the browser keeps offline notes per address, so the port can't change while notes are waiting.

---

## Connect Claude (MCP)

The MCP server reads the `notes/` folder directly over stdio, so Claude can read your notes even when the web server isn't running.

### Claude Code

```powershell
claude mcp add --scope user fauxnotes -- py "C:\path\to\FauxNotes\mcp_server.py"
```

### Claude Desktop

Add to `claude_desktop_config.json` (**Settings -> Developer -> Edit Config**) and restart Claude Desktop:

```json
{
  "mcpServers": {
    "fauxnotes": {
      "command": "py",
      "args": ["C:\\path\\to\\FauxNotes\\mcp_server.py"]
    }
  }
}
```

### MCP Tools

| Tool | Description |
|---|---|
| `list_notes` | Lists notes newest first with dates, page counts, and transcription status (`transcribed` / `needs update`). |
| `read_note` | Returns metadata, any saved transcription (with stale-edit warnings), file paths, and clean OCR-cropped page PNGs (`ocr_optimized: true` by default; supports `pages: "1-3,5"`). |
| `search_notes` | Searches titles, saved transcriptions, and date ranges (`YYYY-MM-DD`). |
| `save_transcription` | Saves Claude's typed Markdown to `transcription.md` (and records the note revision so future edits flag it as stale). |

**Example prompts:**
- *"Read my latest FauxNote and turn it into a prioritised to-do list."*
- *"Transcribe all my notes from this week and save the transcriptions so I can search them later."*

---

## Controls & Shortcuts

| Control | Action |
|---|---|
| **Pen / Eraser / Highlighter / Lasso** | Toolbar buttons, or press **P** / **E** / **H** / **L**. Stylus eraser ends work automatically. Hold still while drawing to snap straight lines, circles, or rectangles. |
| **Lasso selection** | Circle strokes with **L**, then drag to move, tap a colour swatch to recolour, click **Duplicate**, or press **Delete**. |
| **Notebooks & Pinning** | Pin notes from the library card or **⋯** menu; group notes into notebooks via **⋯ -> Set notebook...** and filter using the notebook bar. |
| **Pen only** (hand icon) | Fingers scroll, only the stylus draws. Activates automatically on first stylus touch. |
| **Zoom** | Smooth two-finger pinch (fingers only; also pans). Works with the pen held in your hand, but pen contact always ends the pinch and the pen wins. Zoom out down to half size, or further until the whole page fits on screen in either orientation. Or use the **+** / **-** buttons. |
| **Portrait / Landscape** (rotate icon) | Turns every page of the note sideways. Existing ink stays where it is: ink past the new edge is hidden, not lost, and comes back when you switch back. PDF pages follow the orientation. |
| **Undo / Redo** | Toolbar buttons, or **Ctrl+Z** / **Ctrl+Y**. |
| **More tools** | On narrow screens the toolbar scrolls sideways; a fade and arrow mark the side with more tools. Swipe it, or tap the arrow. |
| **Esc** | Closes the **⋯** menu, or clears a lasso selection. |
| **Pages** | Arrows or **Page Up / Page Down** to switch pages; click the **1 / N** counter to open the page overview & reorder strip; **+** to insert a page; **⋯** menu to clear, delete, or open as PDF. |
| **Live / Follow pill** | Shows connected devices (`Live · 2`). Click in the editor toolbar to toggle auto-following page switches from other devices. |
| **Delete note** | Moves the note to `notes\.trash` (recoverable on your PC for 30 days from deletion, or empty anytime in Settings). |

---

## Storage & Privacy

Every note lives in its own human-readable folder on your PC:

```text
notes/
  2026-12-15-164233-ab12/
    note.json                 title, dates, revision, page list
    strokes.json              vector strokes (keeps the note editable)
    page-01.png, page-02.png  full-page PNGs with your chosen paper style
    note.pdf                  all pages combined into one A4 PDF
    transcription.md          typed text saved by Claude (optional)
    transcription.meta.json   revision when transcription was saved
    _ocr/page-01.png          clean, background-free, ink-cropped PNGs for AI OCR
    _pdf/page-01.jpg          JPEG copies used to assemble note.pdf
  .trash/                     deleted notes (auto-purged 30 days after deletion, or empty anytime in Settings)
```

- **Custom notes folder:** Pass `--notes-dir "D:\My Notes"` to both `server.py` and `mcp_server.py`, or set the `PEN_NOTES_DIR` environment variable.
- **Security:** Local-network only (or `--local-only` for PC-only), optional PBKDF2-SHA256 Wi-Fi passcode (rate-limited guesses) with `HttpOnly; SameSite=Strict` cookies, strict Content Security Policy, Host/Origin DNS-rebinding & CSRF protection, strict payload & PNG/JPEG validation, and atomic temp-file + `fsync` writes.

---

## Troubleshooting

| Issue | Solution |
|---|---|
| Tablet says "site can't be reached" | Ensure both devices are on the same Wi-Fi. Open **Settings** in the desktop launcher and click **Allow in Firewall**, or set your Windows Wi-Fi profile to **Private**. |
| `notes.local` doesn't resolve on an older device | Scan the **QR code** in **Connect tablet** or use the backup IP address shown underneath it. |
| Port already in use | Open **Settings** and switch to another port (such as `8009` or `8080`). |
| Tablet can't connect after changing the port | The firewall rule still allows the old port. Open **Settings** in the desktop launcher and click **Allow in Firewall**. |
| "Let your queued notes sync to the PC first" when changing the port | Notes created or edited offline are still waiting. Reconnect to the same Wi-Fi, wait for the **Queued** badges to clear, then change the port. |
| "Couldn't sync offline notes" message | The PC refused an offline note. The note stays safe on the tablet and is retried on the next sync; open it to save it directly. |
| "Changed on another device" banner | The note was edited elsewhere. Choose **Load the latest** (drops this device's unsaved changes to that note) or **Keep my version**. |

---

<details>
<summary><strong>Developer Guide, Architecture &amp; HTTP API</strong></summary>

### Running Tests & Linters

Requires Python 3.10+ and (for browser tests only) Node 20+.

```bash
python -m pip install pytest hypothesis mypy ruff
python -m pytest                                  # unit, HTTP, MCP, mDNS, QR, tray, OCR, fuzz & crash tests
ruff check . && ruff format --check . && mypy

npm install                                       # @napi-rs/canvas + ESLint for browser tests
npm test                                          # drawing, note model, and end-to-end tests (uses `py` on Windows, `python3` elsewhere; override with PYTHON=...)
npm run lint

PENNOTES_FUZZ_SCALE=20 python -m pytest -k fuzz   # extended fuzzing run
```

### Project Layout

```text
Setup.bat           one-time Windows setup (Desktop shortcut, auto-start, firewall)
start.bat           launch desktop control window + system tray icon
launcher.py         tkinter desktop launcher (stdlib only)
server.py           CLI web server entrypoint
mcp_server.py       stdio MCP server entrypoint
pennotes/
  store.py          notes storage: atomic writes, per-note locking, recovery, search
  validation.py     strict JSON, stroke, PNG CRC, and JPEG header validation
  web.py            HTTP/1.1 server, JSON API, SSE live-sync hub, optional passcode session auth
  mcp.py            JSON-RPC 2.0 MCP protocol and tools
  pdf.py            dependency-free A4 PDF writer (DCTDecode)
  mdns.py           dependency-free RFC 6762 mDNS responder (notes.local)
  qr.py             dependency-free ISO/IEC 18004 QR code SVG generator
  settings.py       persistent settings.json + PBKDF2 passcode helpers
  tray.py           dependency-free Windows system tray icon (Win32 ctypes)
static/             Faux-themed browser app (HTML, CSS, vanilla ES modules)
tests/              pytest + hypothesis suites; tests/js for Node tests
```

### HTTP API

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Server health and version |
| `GET` | `/api/connect` | Local, `.local`, and LAN IP addresses |
| `GET` | `/api/connect/qr.svg` | Dynamic QR code SVG for the active port |
| `GET` / `PUT` | `/api/settings` | Read (including trash stats) or live-switch `{port, mdns_name, pin}` |
| `GET` / `DELETE` | `/api/trash` | Inspect or permanently empty `notes/.trash` (also auto-purges 30 days after deletion) |
| `GET` | `/sw.js` | Service Worker for offline PWA app-shell caching |
| `GET` / `POST` | `/api/auth/status`, `/api/auth/unlock`, `/api/auth/lock` | Optional Wi-Fi passcode session auth |
| `GET` | `/api/events` | Real-time Server-Sent Events stream (per-device `?device=` presence, live strokes, note updates, `Last-Event-ID` replay) |
| `POST` | `/api/notes/{id}/live` | Broadcast ephemeral live stroke points, stroke completion, or page switch over SSE |
| `GET` | `/api/notes` | List notes |
| `POST` | `/api/notes` | Create a note `{title}` |
| `GET` | `/api/notes/{id}` | Note metadata and strokes |
| `PUT` | `/api/notes/{id}` | Save `{title, background, landscape, folder, pinned, revision, pages, images}` (`409` on stale revision unless `force: true`) |
| `PATCH` | `/api/notes/{id}` | Update lightweight metadata `{title, folder, pinned}` without touching strokes |
| `DELETE` | `/api/notes/{id}` | Move note to `.trash` |
| `GET` | `/api/notes/{id}/pages/{n}.png` | Full-page PNG |
| `GET` | `/api/notes/{id}/note.pdf` | Combined A4 PDF |

</details>

---

## Support

If you find FauxNotes useful, you can support development on [Ko-fi](https://ko-fi.com/rimjobs).

## License & Legal

- **License:** Released under the [MIT License](LICENSE). Copyright (c) 2026 FauxNotes contributors.
- **No Warranty:** This software is provided "as is", without warranty of any kind, express or implied. You are responsible for backing up your own notes and verifying any AI-generated transcriptions.
- **Local Network Notice:** FauxNotes serves notes over HTTP on your local network. Use it only on trusted private Wi-Fi, enable the optional Wi-Fi passcode in **Settings** on shared networks, or run with `--local-only` to restrict access to the host PC.
- **Trademarks:** Android and Chrome are trademarks of Google LLC. Windows is a trademark of Microsoft Corporation. Claude is a trademark of Anthropic, PBC. FauxNotes is an independent project and is not affiliated with or endorsed by any of these organisations.
