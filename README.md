<div align="center">
  <img src="static/icon.png" width="160" height="160" alt="FauxNotes icon">
  <h1>FauxNotes</h1>
  <p><strong>Handwritten notes on your device, saved straight to your Windows PC, and readable by AI through MCP.</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Python-3.10%2B-0b1218?style=flat-square&logo=python&logoColor=58f777&labelColor=101a22" alt="Python 3.10+">
    <img src="https://img.shields.io/badge/Dependencies-Zero%20(stdlib%20only)-0b1218?style=flat-square&labelColor=101a22&color=58f777" alt="Zero Dependencies">
    <img src="https://img.shields.io/badge/Platform-Windows%20%2B%20Android-0b1218?style=flat-square&labelColor=101a22&color=2b3842" alt="Windows + Android">
    <img src="https://img.shields.io/badge/MCP-Claude%20Code%20%2F%20Desktop-0b1218?style=flat-square&labelColor=101a22&color=58f777" alt="MCP Ready">
    <img src="https://img.shields.io/badge/License-CC%20BY--NC--SA%204.0-0b1218?style=flat-square&labelColor=101a22&color=2b3842" alt="CC BY-NC-SA 4.0 License">
    <a href="https://ko-fi.com/rimjobs"><img src="https://img.shields.io/badge/Support-Ko--fi-0b1218?style=flat-square&logo=ko-fi&logoColor=58f777&labelColor=101a22&color=2b3842" alt="Support on Ko-fi"></a>
  </p>
</div>

---

No cloud, no app to install. A small Python server runs in your Windows tray; your tablet or phone opens FauxNotes in its browser over home Wi-Fi.

**Made and tested on** a Lenovo Idea Tab (TB336FU, Android 17) and a Windows PC. Apple devices and software (iPhone, iPad, Mac, Safari) haven't been tested, so FauxNotes may not work properly there.

```text
  Tablet (Browser)  ──Wi-Fi──►  FauxNotes on your PC  ──►  notes/ folder  ◄──  mcp_server.py  ◄──  Claude
```

| Note Editor | Library Overview | Locked Note |
|---|---|---|
| ![FauxNotes Note Editor](docs/screenshot-editor.png) | ![FauxNotes Library Overview](docs/screenshot-library.png) | ![FauxNotes locked note asking for its PIN](docs/screenshot-locked.png) |

## Features

- **Low-latency pen** with pressure, highlighter, colour wheel, eraser, lasso, shape snapping and pinch zoom
- **Ballpoint ink on real-feeling paper**: light strokes catch only the paper's fibres, firm ones fill in solid, and every page has its own grain (PDFs stay clean). Prefer smooth lines? Turn it off in Settings → Ink
- **Any stylus**: it learns how hard you usually press, per device. Settings → Pen pressure → **Calibrate** fine-tunes it
- **Live sync** between tablet and PC as you draw, with automatic merging
- **Works offline**: after a [one-time setup](#offline-use), a tablet or phone opens every unlocked note, writes and makes PDFs without the PC, and syncs if it sees the PC again
- **Share** a note as a PDF to email, WhatsApp, Messages, Drive and more
- **Paper**: lined, grid, dotted or blank, portrait or landscape, in any colour from the colour wheel
- **Folders inside folders**: **+ New folder** in the library, or ⋯ → Move to folder… (e.g. `Work/Projects`); plus pins and search
- **Finger or pen**: write with either; picking up a stylus switches to pen mode, with palm rejection. A pen in the air never draws, not even on its way to the next letter
- **Lock notes with a PIN**: blurred in the library, and the PC won't send them to any device without the PIN ([more](#locked-notes))
- **Claude reads your notes** through MCP, with OCR-ready page images
- **Optional passcode** for shared Wi-Fi
- **Trash** keeps deleted notes and pages for 30 days ([restore one](#restore-from-the-trash)); only the PC can empty it early
- **Zero dependencies**: Python standard library only

## Quick Start

1. Download **FauxNotes-x.y.z-portable.zip** from the [latest release](https://github.com/fugnsig/FauxNotes/releases/latest), extract it somewhere permanent, and double-click **`Setup.bat`**. It checks for Python 3.10+, adds a Desktop shortcut, and offers auto-start and a firewall rule.
2. On the PC, click **Connect device** and scan the QR code with your tablet or phone (same Wi-Fi). Or type `http://notes.local:8008`.
3. Optional: tap **Add to Home screen** on the tablet so it opens like an app.

Port, address and passcode live in **Settings** (gear icon, or tray icon → Settings).

The version each device is running shows next to **FauxNotes** in the top left.

**Upgrading:** quit FauxNotes, replace the program files, and keep `notes`, `settings.json` and `tls` (so tablets keep their sharing setup).

## Offline use

Do this once per tablet or phone, on your home Wi-Fi:

1. Gear icon → **Offline use** → **Set up**, and follow the certificate steps (the same setup as [sharing](#sharing)).
2. Tap **Add to Home screen** from the secure version.
3. Leave the library open until Settings → **Offline use** says **Ready**.

- The PC can then stay off. New notes are kept on the device and sync the next time it sees the PC.
- Until they sync, notes exist only on that device: clearing the browser's data or uninstalling the browser deletes them.
- Locked notes and removing folders still need the PC.
- Keep the PC's IP address fixed (reserve it in your router). The secure address uses it, and offline notes stay with that address.

## Sharing

**⋯ → Share…** sends the note's PDF to email, WhatsApp, Drive and more. Use **Chrome** or **Samsung Internet** on the tablet; Firefox can't share files, so there Share downloads the PDF.

Sharing needs a secure page, so each tablet needs a one-time setup. Share walks you through it:

1. Download the certificate.
2. Install it. **Android:** Settings → Security → Install a certificate → CA certificate. **iPhone/iPad** (untested): Settings → Profile Downloaded, then turn it on in About → Certificate Trust Settings.
3. Tap **Open secure version**. From then on the tablet switches by itself.

- Skip the setup and Share simply downloads the PDF.
- The certificate only works for FauxNotes on your home network, never for other sites.
- The PC itself needs no setup.

## Locked notes

**⋯ → Lock note…** The first time, choose a PIN (4 to 12 digits). That one PIN opens every locked note, on every device.

- Leaving a note locks it again; after 10 minutes idle it asks for the PIN again.
- Wrong guesses shut out PIN entry for longer each time, up to an hour.
- Tablets don't keep offline copies of locked notes.
- Claude can still read locked notes, and the files on the PC aren't encrypted: anyone using the PC can open them.

## Restore from the trash

A deleted page is kept as its own one-page note, named like *Shopping (page 2)*.

1. Quit FauxNotes from the tray icon.
2. In `notes\.trash`, find the folder (`page-01.png` inside shows what it is) and move it up into `notes`.
3. Rename it to remove the two underscores and everything after them: `2026-12-27-154500-ab12__20261227-154500` becomes `2026-12-27-154500-ab12`.
4. Start FauxNotes. It's back in the library.

## Connect Claude (MCP)

Claude Code:

```powershell
claude mcp add --scope user fauxnotes -- py "C:\path\to\FauxNotes\mcp_server.py"
```

Claude Desktop: add this to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart.

```json
{ "mcpServers": { "fauxnotes": { "command": "py", "args": ["C:\\path\\to\\FauxNotes\\mcp_server.py"] } } }
```

Tools: `list_notes`, `read_note`, `search_notes`, `save_transcription`. Try *"Read my latest FauxNote and turn it into a to-do list."*

## Shortcuts

| Key | Action |
|---|---|
| **P / E / H / L** | Pen, eraser, highlighter, lasso |
| **Ctrl+Z / Ctrl+Y** | Undo / redo |
| **Page Up / Page Down** | Previous / next page |
| **Delete** | Delete lasso selection |
| **Esc** | Close menu or clear selection |

- Hold still at the end of a stroke to snap it to a line, circle or rectangle (turn off in Settings → Shapes).
- The **hand** button: tap to write with your finger (using the pen switches back), tap again to lock pen only.
- The **Clear page** button, next to Undo and Redo, wipes the page after asking; Undo brings it back.
- **Undo** also brings back a deleted page, until you leave the note. After that, [restore it from the trash](#restore-from-the-trash).

## Troubleshooting

| Problem | Fix |
|---|---|
| Tablet can't reach the site | Same Wi-Fi? In Settings click **Allow in Firewall**, or set the Wi-Fi profile to **Private**. |
| `notes.local` doesn't work | Scan the QR code or use the backup IP address under it. |
| Port in use | Pick another port in Settings. |
| Can't change port: notes queued | Let the **Queued** notes sync first. |
| My finger doesn't write | A pen was used, so fingers scroll. Tap the **hand** button. |
| Strokes turn into shapes when I pause | Turn off Settings → Shapes → **Snap shapes** on that device. |
| Ink looks speckled or broken up | That's the ballpoint look. Turn it off in Settings → Ink on that device. |
| Ink too faint or too dark | Settings → Pen pressure → **Calibrate** on that device, or **Reset** it. |
| Forgot the PIN for locked notes | On the PC: Settings → Locked notes → **Reset PIN**. Notes stay locked; the next one you open asks for a new PIN. |
| Share only downloads the PDF | Use Chrome or Samsung Internet and do the one-time [sharing setup](#sharing). |
| "Changed on another device" | Choose **Load the latest** or **Keep my version**. |
| A device shows an older version | Reload the page on that device while on your home Wi-Fi (or close and reopen the Home screen app). |
| Anything else odd | Turn on **Developer mode** in Settings and check `logs\fauxnotes.log` on the PC. |

<details>
<summary><strong>Storage</strong></summary>

Each note is a plain folder on your PC:

```text
notes/
  2026-12-15-164233-ab12/
    note.json, strokes.json   metadata and editable strokes
    page-01.png, note.pdf     page images and the combined PDF
    transcription.md          text saved by Claude (optional)
    _ocr/, _pdf/              cropped OCR images, PDF parts
  .trash/                     deleted notes and pages, purged after 30 days
  .folders.json               empty folders made with New folder
  .trash-clock.json           when the trash was last checked
tls/                          HTTPS certificate and keys (never commit)
```

Use `--notes-dir "D:\My Notes"` (both servers) or `PEN_NOTES_DIR` to move it.

</details>

<details>
<summary><strong>Developer guide</strong></summary>

```bash
python -m pip install pytest hypothesis mypy ruff
python -m pytest
ruff check . && ruff format --check . && mypy
npm install && npm test && npm run lint
```

```text
server.py / launcher.py   web server (CLI / desktop window + tray)
mcp_server.py             MCP server (stdio)
pennotes/                 store, web, tls, mcp, pdf, mdns, qr, settings, tray, validation
static/                   browser app (vanilla ES modules)
tests/                    pytest; tests/js for Node
```

Tests run with `FAUXNOTES_HOME` set to a temporary folder, so they never touch your settings, certificates or logs.

Main endpoints: `/api/notes` (list, create), `/api/notes/{id}` (get, save, patch, delete), `/api/notes/{id}/note.pdf`, `/api/events` (live sync), `/api/locked` (note PIN), `/api/connect`, `/api/connect/ca.crt`, `/api/settings`.

</details>

## License

[CC BY-NC-SA 4.0](LICENSE) © 2026 fugnsig: free to share and adapt for non-commercial use, with credit, and adaptations stay under the same licence. No selling. Versions before 1.2.1 remain MIT. Provided as is, with no warranty; back up your notes and check AI transcriptions. Use on trusted Wi-Fi, or set a passcode. Android and Chrome are trademarks of Google LLC; Windows of Microsoft; iPhone and iPad of Apple; Firefox of Mozilla; Samsung Internet of Samsung; Claude of Anthropic. FauxNotes is not affiliated with any of them.

Like it? [Support on Ko-fi](https://ko-fi.com/rimjobs).
