# AI Quota & Ration Monitor

A lightweight, privacy-first Windows 11 desktop app for tracking live **OpenAI Codex** and **Google Antigravity (Gemini)** usage quotas, 5-hour rolling windows, weekly burn pace, active chats, and cross-tool rationing recommendations.

Built with **Tauri v2**, **Rust**, **React**, **TypeScript**, **Tailwind CSS v4**, and **SQLite**.

---

## ✨ Key Features

- **Unified Dual-Tool Monitoring** — Track **OpenAI Codex** and **Google Antigravity (Gemini)** side-by-side or individually (`All Tools`, `Antigravity (Gemini)`, `OpenAI Codex`).
- **Live 5-Hour & Weekly Quotas** — Real-time remaining allowance, exact `d h m s` reset countdowns, pulsing 5-hour status beacons, gradient progress bars, and twin semicircle speedometer gauges.
- **Smart Cross-Tool Ration Advisor** — Plain-English recommendations (e.g., *Switch to Gemini*, *Prefer Codex*, *Both Ready*) based on your remaining daily budget and 5-hour headroom.
- **Minimized Floating Desktop Overlay** — Automatically docks a compact `Quota Monitor` card when minimized, featuring a 2×2 `5-hour / Weekly` grid, progress bars, live reset timers, and quick refresh/pop-out controls.
- **Dark Glassmorphism & Warm Light Themes** — Frosted dark glassmorphism across both the main dashboard and floating overlay, plus a clean warm light theme.
- **Interactive Analytics (`Recharts`)** — Switch between **Weekly Pace** (actual vs. ideal burn with Auto Zoom), **5-Hour Burst**, **Daily Burn**, and **Hourly** usage charts.
- **Models & Sessions Breakdown** — Per-model estimated quota share, cache hit rate, uncached vs. output tokens, active parallel chat tracking, and **Long chat** context-bloat alerts.
- **System Tray & Threshold Alerts** — Color-coded dynamic tray icon (Green / Amber / Red), minimize-to-overlay, close-to-tray, Windows toast notifications with cooldown gating, and launch-at-login support.

---

## 🖼️ Screenshots



| Dashboard (Dark Glassmorphism) | Minimized Floating Overlay |
| --- | --- |
| <img width="1891" height="990" alt="image" src="https://github.com/user-attachments/assets/dd22b099-3a22-4dd4-b69d-64c6347561cb" /> | <img width="349" height="281" alt="image" src="https://github.com/user-attachments/assets/515ed23b-ab50-492b-9c71-9c189052a995" /> |
| <img width="1167" height="950" alt="image" src="https://github.com/user-attachments/assets/75c2e10b-beb9-4f45-a793-a7c030fb8546" /> | <img width="344" height="279" alt="image" src="https://github.com/user-attachments/assets/d54b3e1b-05b5-4b53-b943-7f61dcacf4cc" /> |
---

## ⚙️ How It Works (100% Local & Zero Secrets)

This app requires **no API keys, no `.env` file, and no cloud telemetry**:

| Provider | Quota Source | Local Session & Token Source |
| :--- | :--- | :--- |
| **OpenAI Codex** | Official `codex app-server` JSON-RPC (`account/rateLimits/read`, zero quota deducted) | `%USERPROFILE%\.codex\sessions\**\*.jsonl`, `session_index.jsonl`, and read-only `codex.db` |
| **Antigravity (Gemini)** | Official `agy` CLI (`agy -p "/usage" --output-format json`, zero quota deducted) | Read-only SQLite scan of `%USERPROFILE%\.gemini\antigravity*\conversations\*.db` |

- **Local Storage:** History, settings, and file offsets are stored in a local SQLite WAL database outside your coding workspaces at:
  `%APPDATA%\com.azwar.ai-quota-monitor\monitor.db`
- **Live Updates:** Uses OS file watchers (`notify`) for instant local turn updates and polls official CLI quota endpoints every 5 minutes (plus on manual refresh).

---

## 🛠️ Tech Stack

- **Desktop & Backend:** [Tauri v2](https://v2.tauri.app/), Rust, `rusqlite` (bundled SQLite), `notify`, `tauri-plugin-notification`, `tauri-plugin-autostart`
- **Frontend:** React, TypeScript, Vite, Tailwind CSS v4, Recharts, Lucide Icons

---

## 🚀 Getting Started

### Prerequisites

- **Windows 11** (with WebView2)
- **Node.js** 20+ & **npm**
- **Rust** toolchain (`rustup` + `cargo`)
- **OpenAI Codex CLI** (`codex`) and/or **Antigravity CLI** (`agy`) signed in locally

### Install & Run in Development

```powershell
npm install
npm run tauri dev
```

### Build Windows Installer (`.exe`)

```powershell
npm run tauri build
```

The NSIS installer will be generated under `src-tauri/target/release/bundle/nsis/`.

---

## 🔒 Privacy

- All data stays strictly on your machine.
- Conversation databases and session logs are opened **read-only** and only aggregate metadata/token counts are recorded.
- No credentials or tokens are stored inside this repository.

---

## 📄 License

MIT
