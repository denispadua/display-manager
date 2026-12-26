# Monitor Control (GNOME Shell Extension)

A native GNOME Shell extension for Fedora (GNOME 48–51, Wayland & X11) that upgrades the built-in **`Super + P`** display switcher so desktop multi-monitor setups get all four modes:

1. **PC screen only** — enables only your primary monitor
2. **Mirror** — duplicates displays at the best shared resolution
3. **Join Displays** — extends displays while remembering your previous layout, refresh rates, scaling, and orientation
4. **Secondary screen only** — enables only your secondary monitor

On desktop PCs without a built-in laptop panel, GNOME Shell normally hides single-screen options from `Super + P`. This extension restores them natively using Mutter's `org.gnome.Mutter.DisplayConfig` D-Bus API.

## Installation

```bash
chmod +x install.sh
./install.sh
```

> **Note (Wayland):** The first time you install a new GNOME Shell extension on Wayland, log out and log back in once so GNOME Shell loads it, then enable it:
>
> ```bash
> gnome-extensions enable monitor-control@local
> ```

For development (symlinks this folder into `~/.local/share/gnome-shell/extensions/`):

```bash
./install.sh --dev
```

To uninstall:

```bash
./install.sh --uninstall
```

## Usage

Press **`Super + P`** (or your keyboard's Display key) to open the switcher overlay:

- **Click** any mode to apply it immediately
- **`Super + P`**, **`P`**, or **`Left` / `Right` arrows** to highlight a mode, then **`Enter`** or **`Space`** to apply
- **`1` / `2` / `3` / `4`** to jump directly to *PC screen only*, *Mirror*, *Join Displays*, or *Secondary screen only*
- **`Escape`** or click outside to cancel

## Preferences

Open extension preferences to explicitly pick or swap your **PC Screen** and **Secondary Screen**, or switch between **Stay open until selected (Windows style)** and **Apply on Super release (GNOME style)**:

```bash
gnome-extensions prefs monitor-control@local
```

## Files

- `metadata.json` — Extension metadata (`shell-version`: 48–51)
- `extension.js` — Hooks `switch-monitor` (`Super + P`) and renders the native `SwitcherPopup` overlay
- `monitorController.js` — `org.gnome.Mutter.DisplayConfig` D-Bus client with state caching and layout persistence
- `prefs.js` — Libadwaita preferences window for display assignment and behavior
- `stylesheet.css` — Overlay tile styling matching GNOME Shell themes
- `schemas/org.gnome.shell.extensions.monitor-control.gschema.xml` — GSettings schema
- `install.sh` — Schema compiler and installer/uninstaller script
