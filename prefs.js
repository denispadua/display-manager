import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const DISPLAY_CONFIG_BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_CONFIG_INTERFACE = 'org.gnome.Mutter.DisplayConfig';

function unwrap(value) {
    if (value instanceof GLib.Variant)
        return value.deepUnpack();
    return value;
}

function fetchConnectedMonitors(cancellable) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS_NAME,
            DISPLAY_CONFIG_OBJECT_PATH,
            DISPLAY_CONFIG_INTERFACE,
            'GetCurrentState',
            null,
            new GLib.VariantType('(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})'),
            Gio.DBusCallFlags.NO_AUTO_START,
            5000,
            cancellable,
            (conn, res) => {
                try {
                    const variant = conn.call_finish(res);
                    const [, rawMonitors, rawLogicalMonitors] = variant.deepUnpack();

                    const activeConnectors = new Set();
                    let primaryConnector = null;
                    for (const lm of rawLogicalMonitors) {
                        const [, , , , isPrimary, lmSpecs] = lm;
                        for (const [connector] of lmSpecs) {
                            activeConnectors.add(connector);
                            if (isPrimary && !primaryConnector)
                                primaryConnector = connector;
                        }
                    }

                    const monitors = rawMonitors.map(([spec, rawModes, rawProps]) => {
                        const [connector, , product] = spec;
                        const displayName = rawProps?.['display-name']
                            ? unwrap(rawProps['display-name'])
                            : (product || connector);
                        const isBuiltin = rawProps?.['is-builtin']
                            ? Boolean(unwrap(rawProps['is-builtin']))
                            : false;

                        let resolution = '';
                        for (const modeTuple of rawModes) {
                            const [, w, h, refresh, , , modeProps] = modeTuple;
                            const isCurrent = Boolean(modeProps?.['is-current'] && unwrap(modeProps['is-current']));
                            const isPreferred = Boolean(modeProps?.['is-preferred'] && unwrap(modeProps['is-preferred']));
                            if (isCurrent || (!resolution && isPreferred))
                                resolution = `${w}×${h} @ ${Math.round(refresh)}Hz`;
                            if (isCurrent)
                                break;
                        }

                        return {
                            connector,
                            displayName,
                            isBuiltin,
                            isActive: activeConnectors.has(connector),
                            isPrimary: connector === primaryConnector,
                            resolution,
                        };
                    });

                    resolve(monitors);
                } catch (err) {
                    reject(err);
                }
            }
        );
    });
}

function formatMonitorChoice(monitor) {
    const parts = [monitor.connector];
    if (monitor.displayName && monitor.displayName !== monitor.connector)
        parts.push(monitor.displayName);
    if (monitor.resolution)
        parts.push(`(${monitor.resolution})`);
    if (monitor.isBuiltin)
        parts.push('[Built-in]');
    return parts.join(' — ');
}

export default class MonitorControlPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const cancellable = new Gio.Cancellable();
        window.connect('close-request', () => {
            cancellable.cancel();
            return false;
        });

        const page = new Adw.PreferencesPage({
            title: 'Monitor Control',
            icon_name: 'video-display-symbolic',
        });
        window.add(page);

        // --- Display Assignment Group ---
        const displayGroup = new Adw.PreferencesGroup({
            title: 'Display Assignment',
            description: 'Choose which physical display is treated as the PC screen and which is the Secondary screen when pressing Super + P.',
        });
        page.add(displayGroup);

        const pcRow = new Adw.ComboRow({
            title: 'PC Screen',
            subtitle: 'Used for "PC screen only" and set as primary in "Join Displays"',
        });
        displayGroup.add(pcRow);

        const secondaryRow = new Adw.ComboRow({
            title: 'Secondary Screen',
            subtitle: 'Used for "Secondary screen only"',
        });
        displayGroup.add(secondaryRow);

        let connectorValues = [''];
        let lastMonitors = [];
        let updatingCombos = false;

        const populateCombos = monitors => {
            lastMonitors = monitors;
            updatingCombos = true;
            try {
                const currentPc = settings.get_string('primary-monitor').trim();
                const currentSec = settings.get_string('secondary-monitor').trim();

                const labels = ['Auto-detect'];
                connectorValues = [''];

                for (const monitor of monitors) {
                    labels.push(formatMonitorChoice(monitor));
                    connectorValues.push(monitor.connector);
                }

                // Preserve manually saved connectors even if currently unplugged
                for (const savedConn of [currentPc, currentSec]) {
                    if (savedConn && !connectorValues.includes(savedConn)) {
                        labels.push(`${savedConn} (disconnected)`);
                        connectorValues.push(savedConn);
                    }
                }

                pcRow.model = Gtk.StringList.new(labels);
                secondaryRow.model = Gtk.StringList.new(labels);

                const pcIdx = Math.max(0, connectorValues.indexOf(currentPc));
                const secIdx = Math.max(0, connectorValues.indexOf(currentSec));
                pcRow.selected = pcIdx;
                secondaryRow.selected = secIdx;
            } finally {
                updatingCombos = false;
            }
        };

        pcRow.connect('notify::selected', () => {
            if (updatingCombos)
                return;
            const value = connectorValues[pcRow.selected] ?? '';
            settings.set_string('primary-monitor', value);
        });

        secondaryRow.connect('notify::selected', () => {
            if (updatingCombos)
                return;
            const value = connectorValues[secondaryRow.selected] ?? '';
            settings.set_string('secondary-monitor', value);
        });

        // Swap & Refresh controls
        const actionsRow = new Adw.ActionRow({
            title: 'Quick Actions',
            subtitle: 'Swap assigned displays or refresh the detected display list',
        });

        const buttonBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });

        const swapButton = new Gtk.Button({
            label: 'Swap Displays',
            valign: Gtk.Align.CENTER,
        });
        swapButton.connect('clicked', () => {
            let pc = settings.get_string('primary-monitor').trim();
            let sec = settings.get_string('secondary-monitor').trim();

            let savedRoles = {};
            try {
                savedRoles = JSON.parse(settings.get_string('saved-monitor-prefs') || '{}').roles ?? {};
            } catch {
                savedRoles = {};
            }

            const connected = lastMonitors.map(m => m.connector);
            if (!pc) {
                if (savedRoles.pc && connected.includes(savedRoles.pc))
                    pc = savedRoles.pc;
                else
                    pc = lastMonitors.find(m => m.isBuiltin)?.connector ??
                        lastMonitors.find(m => m.isPrimary)?.connector ??
                        connected[0] ?? '';
            }
            if (!sec) {
                if (savedRoles.secondary && savedRoles.secondary !== pc && connected.includes(savedRoles.secondary))
                    sec = savedRoles.secondary;
                else
                    sec = connected.find(c => c !== pc) ?? '';
            }

            if (pc && sec) {
                settings.set_string('primary-monitor', sec);
                settings.set_string('secondary-monitor', pc);
                loadMonitors();
            }
        });
        buttonBox.append(swapButton);

        const refreshButton = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: 'Refresh detected displays',
            valign: Gtk.Align.CENTER,
        });
        refreshButton.connect('clicked', () => loadMonitors());
        buttonBox.append(refreshButton);

        actionsRow.add_suffix(buttonBox);
        displayGroup.add(actionsRow);

        // --- Behavior Group ---
        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Switcher Behavior',
            description: 'Configure how the Super + P overlay behaves and saves changes.',
        });
        page.add(behaviorGroup);

        const behaviorChoices = ['sticky', 'hold'];
        const behaviorRow = new Adw.ComboRow({
            title: 'Super + P Popup Mode',
            subtitle: 'Stay open for clicking/Enter (Windows style) or apply when releasing Super (GNOME style)',
            model: Gtk.StringList.new([
                'Stay open until selected (Click / Enter / 1–4)',
                'Apply on Super release (GNOME style)',
            ]),
        });
        const currentBehavior = settings.get_string('popup-behavior');
        behaviorRow.selected = Math.max(0, behaviorChoices.indexOf(currentBehavior));
        behaviorRow.connect('notify::selected', () => {
            const value = behaviorChoices[behaviorRow.selected] ?? 'sticky';
            settings.set_string('popup-behavior', value);
        });
        behaviorGroup.add(behaviorRow);

        const persistRow = new Adw.SwitchRow({
            title: 'Save Display Configuration Permanently',
            subtitle: 'Remember the selected mode across logins and reboots',
        });
        settings.bind('persist-config', persistRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(persistRow);

        // --- Shortcuts Info Group ---
        const infoGroup = new Adw.PreferencesGroup({
            title: 'Shortcuts inside the Super + P Overlay',
        });
        page.add(infoGroup);

        const shortcutRows = [
            ['Super + P', 'Open display switcher / cycle next mode'],
            ['Left / Right Arrows', 'Select previous or next mode'],
            ['1, 2, 3, 4', 'Jump directly to PC only, Mirror, Join, or Secondary only'],
            ['Enter / Space / Click', 'Apply selected display mode'],
            ['Escape / Click outside', 'Close without changing displays'],
        ];
        for (const [key, desc] of shortcutRows) {
            infoGroup.add(new Adw.ActionRow({
                title: key,
                subtitle: desc,
            }));
        }

        // Initial populate
        const loadMonitors = () => {
            fetchConnectedMonitors(cancellable)
                .then(monitors => populateCombos(monitors))
                .catch(err => {
                    if (!cancellable.is_cancelled()) {
                        console.error(`[MonitorControl] Failed to fetch displays: ${err.message}`);
                        populateCombos([]);
                    }
                });
        };

        populateCombos([]);
        loadMonitors();
    }
}
