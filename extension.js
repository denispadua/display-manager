import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SwitcherPopup from 'resource:///org/gnome/shell/ui/switcherPopup.js';

import {DisplayMode, MonitorController} from './monitorController.js';

const ICON_SIZE = 72;

function formatShortMonitorLabel(monitor) {
    if (!monitor)
        return '';
    const name = monitor.displayName || monitor.connector;
    if (name === monitor.connector)
        return monitor.connector;
    const trimmed = name.length > 18 ? `${name.slice(0, 17)}…` : name;
    return `${monitor.connector} · ${trimmed}`;
}

const MonitorSwitcherList = GObject.registerClass(
class MonitorSwitcherList extends SwitcherPopup.SwitcherList {
    _init(items, activeMode) {
        super._init(false);

        for (const item of items)
            this._addModeItem(item, item.mode === activeMode);
    }

    _addModeItem(item, isActive) {
        const box = new St.BoxLayout({
            style_class: 'monitor-control-item',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const icon = new St.Icon({
            icon_name: item.icon,
            icon_size: ICON_SIZE,
            style_class: 'monitor-control-icon',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(icon);

        const title = new St.Label({
            text: item.label,
            style_class: 'monitor-control-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(title);

        const subtitleText = item.subtitle || (isActive ? 'Active' : ' ');
        const subtitle = new St.Label({
            text: subtitleText,
            style_class: isActive
                ? 'monitor-control-subtitle monitor-control-subtitle-active'
                : 'monitor-control-subtitle',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(subtitle);

        const indicator = new St.Widget({
            style_class: isActive
                ? 'monitor-control-dot monitor-control-dot-active'
                : 'monitor-control-dot',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(indicator);

        this.addItem(box, title);
    }
});

const MonitorSwitcherPopup = GObject.registerClass(
class MonitorSwitcherPopup extends SwitcherPopup.SwitcherPopup {
    _init(controller, settings) {
        const {pc, secondary} = controller.resolveMonitors();
        const activeMode = controller.detectCurrentMode();
        const sticky = settings.get_string('popup-behavior') !== 'hold';

        const items = [
            {
                mode: DisplayMode.PC_ONLY,
                icon: 'shell-display-built-in-only-symbolic',
                label: 'PC screen only',
                subtitle: formatShortMonitorLabel(pc),
            },
            {
                mode: DisplayMode.MIRROR,
                icon: 'shell-display-mirror-symbolic',
                label: 'Mirror',
                subtitle: activeMode === DisplayMode.MIRROR ? 'Active' : 'Duplicate displays',
            },
            {
                mode: DisplayMode.JOIN,
                icon: 'shell-display-extend-all-symbolic',
                label: 'Join Displays',
                subtitle: activeMode === DisplayMode.JOIN ? 'Active' : 'Extend displays',
            },
            {
                mode: DisplayMode.SECONDARY_ONLY,
                icon: 'shell-display-external-only-symbolic',
                label: 'Secondary screen only',
                subtitle: formatShortMonitorLabel(secondary),
            },
        ];

        super._init(items);

        this._controller = controller;
        this._activeMode = activeMode;
        this._sticky = sticky;
        this._switcherList = new MonitorSwitcherList(items, activeMode);
    }

    show(backward, binding, mask) {
        const effectiveMask = this._sticky ? 0 : mask;
        const shown = super.show(backward, binding, effectiveMask);
        if (shown && this._sticky)
            this._showImmediately();
        return shown;
    }

    _resetNoModsTimeout() {
        if (this._sticky)
            return;
        super._resetNoModsTimeout();
    }

    _initialSelection(backward) {
        const currentIndex = this._items.findIndex(item => item.mode === this._activeMode);
        const baseIndex = currentIndex >= 0 ? currentIndex : 0;

        if (this._sticky) {
            this._select(baseIndex);
        } else if (backward) {
            this._select((baseIndex - 1 + this._items.length) % this._items.length);
        } else {
            this._select((baseIndex + 1) % this._items.length);
        }
    }

    _keyPressHandler(keysym, action) {
        if (action === Meta.KeyBindingAction.SWITCH_MONITOR ||
            keysym === Clutter.KEY_p ||
            keysym === Clutter.KEY_P) {
            this._select(this._next());
            return Clutter.EVENT_STOP;
        }

        if (keysym === Clutter.KEY_Left || keysym === Clutter.KEY_Up) {
            this._select(this._previous());
            return Clutter.EVENT_STOP;
        }

        if (keysym === Clutter.KEY_Right || keysym === Clutter.KEY_Down) {
            this._select(this._next());
            return Clutter.EVENT_STOP;
        }

        // Direct number shortcuts 1-4
        const digitKeys = [
            Clutter.KEY_1,
            Clutter.KEY_2,
            Clutter.KEY_3,
            Clutter.KEY_4,
        ];
        const digitIndex = digitKeys.indexOf(keysym);
        if (digitIndex >= 0 && digitIndex < this._items.length) {
            this._select(digitIndex);
            this._finish(Clutter.get_current_event_time());
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _finish(timestamp) {
        const item = this._items[this._selectedIndex];
        super._finish(timestamp);

        if (!item)
            return;

        this._controller.applyMode(item.mode).catch(err => {
            console.error(`[MonitorControl] Failed to apply mode ${item.mode}: ${err.message}`);
            Main.notifyError('Monitor Control', `Failed to switch display mode: ${err.message}`);
        });
    }
});

export default class MonitorControlExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._controller = new MonitorController(this._settings);
        this._popup = null;

        Main.wm.setCustomKeybindingHandler(
            'switch-monitor',
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            this._onSwitchMonitor.bind(this)
        );
    }

    disable() {
        if (this._popup) {
            this._popup.destroy();
            this._popup = null;
        }

        Main.wm.setCustomKeybindingHandler(
            'switch-monitor',
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            Main.wm._startSwitcher.bind(Main.wm)
        );

        if (this._controller) {
            this._controller.destroy();
            this._controller = null;
        }

        this._settings = null;
    }

    _onSwitchMonitor(_display, _window, _event, binding) {
        // If popup is already open, close it cleanly on re-trigger (or let its modal handler cycle)
        if (this._popup) {
            this._popup.destroy();
            this._popup = null;
        }

        const state = this._controller.cachedState;
        if (!state) {
            // Kick off refresh and inform user if display state isn't ready yet
            this._controller.refreshState().then(fresh => {
                if (fresh && fresh.monitors.length >= 2)
                    this._openPopup(binding);
                else
                    this._showSingleMonitorOsd();
            }).catch(err => {
                console.error(`[MonitorControl] Could not query displays: ${err.message}`);
                Main.notifyError('Monitor Control', 'Could not query connected displays.');
            });
            return;
        }

        if (state.monitors.length < 2) {
            // Refresh in background in case a monitor was just plugged in
            this._controller.refreshState().catch(() => {});
            this._showSingleMonitorOsd();
            return;
        }

        this._openPopup(binding);
    }

    _openPopup(binding) {
        if (!this._controller || !this._settings)
            return;

        const popup = new MonitorSwitcherPopup(this._controller, this._settings);
        this._popup = popup;
        popup.connect('destroy', () => {
            if (this._popup === popup)
                this._popup = null;
        });

        const reversed = binding ? binding.is_reversed() : false;
        const name = binding ? binding.get_name() : 'switch-monitor';
        const mask = binding ? binding.get_mask() : 0;

        if (!popup.show(reversed, name, mask))
            popup.destroy();
    }

    _showSingleMonitorOsd() {
        const icon = new Gio.ThemedIcon({name: 'video-display-symbolic'});
        Main.osdWindowManager.showAll(icon, 'Only one display connected', null, null);
    }
}
