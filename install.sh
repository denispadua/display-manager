#!/usr/bin/env bash
set -euo pipefail

UUID="monitor-control@local"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_BASE="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions"
DEST_DIR="$EXT_BASE/$UUID"

usage() {
    cat <<EOF
Usage: $(basename "$0") [--dev | --uninstall]

  (no args)    Compile schema and install extension to $DEST_DIR
  --dev        Compile schema and symlink project folder to $DEST_DIR
  --uninstall  Disable and remove the installed extension
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
    usage
    exit 0
fi

if [[ "${1:-}" == "--uninstall" ]]; then
    if command -v gnome-extensions >/dev/null 2>&1; then
        gnome-extensions disable "$UUID" 2>/dev/null || true
    fi
    rm -rf "$DEST_DIR"
    echo "Uninstalled $UUID from $DEST_DIR."
    exit 0
fi

if ! command -v glib-compile-schemas >/dev/null 2>&1; then
    echo "Error: glib-compile-schemas is required (install glib2-devel or glib2)." >&2
    exit 1
fi

echo "Compiling GSettings schema..."
glib-compile-schemas "$SRC_DIR/schemas"

mkdir -p "$EXT_BASE"

if [[ "${1:-}" == "--dev" ]]; then
    rm -rf "$DEST_DIR"
    ln -s "$SRC_DIR" "$DEST_DIR"
    echo "Linked $SRC_DIR -> $DEST_DIR"
else
    rm -rf "$DEST_DIR"
    mkdir -p "$DEST_DIR/schemas"
    cp "$SRC_DIR/metadata.json" \
       "$SRC_DIR/extension.js" \
       "$SRC_DIR/monitorController.js" \
       "$SRC_DIR/prefs.js" \
       "$SRC_DIR/stylesheet.css" \
       "$DEST_DIR/"
    cp "$SRC_DIR/schemas/org.gnome.shell.extensions.monitor-control.gschema.xml" \
       "$SRC_DIR/schemas/gschemas.compiled" \
       "$DEST_DIR/schemas/"
    echo "Installed $UUID to $DEST_DIR"
fi

if command -v gnome-extensions >/dev/null 2>&1; then
    if gnome-extensions info "$UUID" >/dev/null 2>&1; then
        gnome-extensions enable "$UUID" && echo "Enabled $UUID."
    else
        echo ""
        echo "Installation complete!"
        echo "On GNOME Wayland, log out and log back in once so GNOME Shell discovers the new extension, then run:"
        echo "  gnome-extensions enable $UUID"
        echo ""
        echo "To configure which monitor is PC screen vs Secondary screen:"
        echo "  gnome-extensions prefs $UUID"
    fi
fi
