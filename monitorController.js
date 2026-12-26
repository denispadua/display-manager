import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

const DISPLAY_CONFIG_BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_CONFIG_INTERFACE = 'org.gnome.Mutter.DisplayConfig';

export const DisplayMode = Object.freeze({
    PC_ONLY: 'pc-only',
    MIRROR: 'mirror',
    JOIN: 'join',
    SECONDARY_ONLY: 'secondary-only',
});

const ConfigMethod = Object.freeze({
    VERIFY: 0,
    TEMPORARY: 1,
    PERSISTENT: 2,
});

const LayoutMode = Object.freeze({
    LOGICAL: 1,
    PHYSICAL: 2,
});

function unwrap(value) {
    if (value instanceof GLib.Variant)
        return value.deepUnpack();
    return value;
}

function unpackProps(rawProps) {
    const props = {};
    if (!rawProps)
        return props;

    for (const [key, value] of Object.entries(rawProps))
        props[key] = unwrap(value);
    return props;
}

function parseDisplayState(variant) {
    const [serial, rawMonitors, rawLogicalMonitors, rawStateProps] = variant.deepUnpack();
    const stateProps = unpackProps(rawStateProps);

    const monitors = rawMonitors.map(([spec, rawModes, rawMonitorProps]) => {
        const [connector, vendor, product, monitorSerial] = spec;
        const props = unpackProps(rawMonitorProps);

        const modes = rawModes.map(modeTuple => {
            const [
                id,
                width,
                height,
                refreshRate,
                preferredScale,
                supportedScales,
                rawModeProps,
            ] = modeTuple;
            const modeProps = unpackProps(rawModeProps);
            return {
                id,
                width,
                height,
                refreshRate,
                preferredScale,
                supportedScales,
                isCurrent: Boolean(modeProps['is-current']),
                isPreferred: Boolean(modeProps['is-preferred']),
                isInterlaced: Boolean(modeProps['is-interlaced']),
            };
        });

        const currentMode = modes.find(m => m.isCurrent) ?? null;
        const preferredMode = modes.find(m => m.isPreferred) ?? modes[0] ?? null;

        return {
            connector,
            vendor: vendor || '',
            product: product || '',
            serial: monitorSerial || '',
            displayName: props['display-name'] || product || connector,
            isBuiltin: Boolean(props['is-builtin']),
            colorMode: typeof props['color-mode'] === 'number' ? props['color-mode'] : null,
            rgbRange: typeof props['rgb-range'] === 'number' ? props['rgb-range'] : null,
            modes,
            currentMode,
            preferredMode,
            properties: props,
        };
    });

    const logicalMonitors = rawLogicalMonitors.map(lmTuple => {
        const [x, y, scale, transform, primary, lmMonitorSpecs, rawLmProps] = lmTuple;
        const connectors = lmMonitorSpecs.map(([connector]) => connector);
        return {
            x,
            y,
            scale,
            transform,
            primary: Boolean(primary),
            connectors,
            properties: unpackProps(rawLmProps),
        };
    });

    return {
        serial,
        monitors,
        logicalMonitors,
        layoutMode: stateProps['layout-mode'] ?? LayoutMode.LOGICAL,
        supportsChangingLayoutMode: Boolean(stateProps['supports-changing-layout-mode']),
        supportsMirroring: stateProps['supports-mirroring'] !== false,
        properties: stateProps,
    };
}

function isRotatedTransform(transform) {
    // 1=90, 3=270, 5=flipped-90, 7=flipped-270
    return transform === 1 || transform === 3 || transform === 5 || transform === 7;
}

function computeLogicalSize(mode, scale, transform, layoutMode) {
    const rawW = isRotatedTransform(transform) ? mode.height : mode.width;
    const rawH = isRotatedTransform(transform) ? mode.width : mode.height;

    if (layoutMode === LayoutMode.LOGICAL) {
        return {
            width: Math.round(rawW / scale),
            height: Math.round(rawH / scale),
        };
    }

    return {width: rawW, height: rawH};
}

function pickValidScale(mode, desiredScale) {
    const scales = mode.supportedScales?.length ? mode.supportedScales : [1.0];
    if (typeof desiredScale === 'number' && Number.isFinite(desiredScale)) {
        let closest = null;
        let minDiff = Infinity;
        for (const s of scales) {
            const diff = Math.abs(s - desiredScale);
            if (diff < minDiff) {
                minDiff = diff;
                closest = s;
            }
        }
        if (closest !== null && minDiff <= 0.15)
            return closest;
    }

    if (typeof mode.preferredScale === 'number' && scales.includes(mode.preferredScale))
        return mode.preferredScale;

    return scales[0] ?? 1.0;
}

function buildMonitorOptions(monitor, savedPref) {
    const options = {};
    const colorMode = savedPref?.colorMode ?? monitor.colorMode;
    const rgbRange = savedPref?.rgbRange ?? monitor.rgbRange;

    if (typeof colorMode === 'number' && colorMode > 0)
        options['color-mode'] = GLib.Variant.new_uint32(colorMode);
    if (typeof rgbRange === 'number' && rgbRange > 0)
        options['rgb-range'] = GLib.Variant.new_uint32(rgbRange);

    return options;
}

function pickMonitorMode(monitor, savedPref) {
    if (monitor.currentMode)
        return monitor.currentMode;

    if (savedPref?.modeId) {
        const savedMode = monitor.modes.find(m => m.id === savedPref.modeId);
        if (savedMode)
            return savedMode;
    }

    if (monitor.preferredMode)
        return monitor.preferredMode;

    // Fallback: highest resolution, then highest refresh rate, prefer non-interlaced
    const sorted = [...monitor.modes].sort((a, b) => {
        if (a.isInterlaced !== b.isInterlaced)
            return a.isInterlaced ? 1 : -1;
        const areaDiff = (b.width * b.height) - (a.width * a.height);
        if (areaDiff !== 0)
            return areaDiff;
        return b.refreshRate - a.refreshRate;
    });
    return sorted[0] ?? null;
}

function findBestMirrorConfig(monitors, layoutMode) {
    if (monitors.length < 2)
        return null;

    const first = monitors[0];
    const candidateResolutions = new Map();

    for (const mode of first.modes) {
        if (mode.isInterlaced)
            continue;
        const key = `${mode.width}x${mode.height}`;
        const existing = candidateResolutions.get(key);
        if (!existing || mode.refreshRate > existing.refreshRate)
            candidateResolutions.set(key, mode);
    }

    // Sort candidate resolutions largest area first
    const sortedKeys = [...candidateResolutions.keys()].sort((ka, kb) => {
        const a = candidateResolutions.get(ka);
        const b = candidateResolutions.get(kb);
        return (b.width * b.height) - (a.width * a.height);
    });

    for (const key of sortedKeys) {
        const matchedModes = [];
        let allMatched = true;

        for (const monitor of monitors) {
            const matching = monitor.modes
                .filter(m => !m.isInterlaced && `${m.width}x${m.height}` === key)
                .sort((a, b) => b.refreshRate - a.refreshRate);

            if (matching.length === 0) {
                allMatched = false;
                break;
            }
            matchedModes.push({monitor, mode: matching[0]});
        }

        if (!allMatched)
            continue;

        // Find a common scale supported by every monitor's chosen mode
        let commonScales = [...(matchedModes[0].mode.supportedScales ?? [1.0])];
        for (let i = 1; i < matchedModes.length; i++) {
            const scales = matchedModes[i].mode.supportedScales ?? [1.0];
            commonScales = commonScales.filter(s =>
                scales.some(other => Math.abs(other - s) < 0.01));
        }

        const scale = commonScales.includes(1.0)
            ? 1.0
            : (commonScales[0] ?? 1.0);

        return {matchedModes, scale, layoutMode};
    }

    return null;
}

export class MonitorController {
    constructor(settings) {
        this._settings = settings;
        this._state = null;
        this._signalId = 0;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;

        this._signalId = Gio.DBus.session.signal_subscribe(
            DISPLAY_CONFIG_BUS_NAME,
            DISPLAY_CONFIG_INTERFACE,
            'MonitorsChanged',
            DISPLAY_CONFIG_OBJECT_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            () => {
                this.refreshState().catch(err =>
                    console.error(`[MonitorControl] Failed refreshing state: ${err.message}`));
            }
        );

        this.refreshState().catch(err =>
            console.error(`[MonitorControl] Initial state fetch failed: ${err.message}`));
    }

    destroy() {
        this._destroyed = true;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._signalId) {
            Gio.DBus.session.signal_unsubscribe(this._signalId);
            this._signalId = 0;
        }
        this._state = null;
        this._settings = null;
    }

    get cachedState() {
        return this._state;
    }

    async refreshState() {
        if (this._destroyed)
            return null;

        const variant = await new Promise((resolve, reject) => {
            Gio.DBus.session.call(
                DISPLAY_CONFIG_BUS_NAME,
                DISPLAY_CONFIG_OBJECT_PATH,
                DISPLAY_CONFIG_INTERFACE,
                'GetCurrentState',
                null,
                new GLib.VariantType('(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})'),
                Gio.DBusCallFlags.NO_AUTO_START,
                5000,
                this._cancellable,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                }
            );
        });

        if (this._destroyed)
            return null;

        const state = parseDisplayState(variant);
        this._state = state;
        this._snapshotActiveMonitors(state);
        return state;
    }

    _loadSavedPrefs() {
        try {
            const raw = this._settings.get_string('saved-monitor-prefs');
            const parsed = JSON.parse(raw || '{}');
            return {
                monitors: parsed.monitors ?? {},
                roles: parsed.roles ?? {},
                joinLayout: parsed.joinLayout ?? null,
            };
        } catch {
            return {monitors: {}, roles: {}, joinLayout: null};
        }
    }

    _saveSavedPrefs(data) {
        if (this._destroyed || !this._settings)
            return;
        try {
            const serialized = JSON.stringify(data);
            if (serialized !== this._settings.get_string('saved-monitor-prefs'))
                this._settings.set_string('saved-monitor-prefs', serialized);
        } catch (err) {
            console.error(`[MonitorControl] Failed saving monitor prefs: ${err.message}`);
        }
    }

    _snapshotActiveMonitors(state) {
        if (!state || state.monitors.length === 0)
            return;

        const saved = this._loadSavedPrefs();
        const monitorByConnector = new Map(state.monitors.map(m => [m.connector, m]));
        const isExtended = state.logicalMonitors.length >= 2;
        const activeConnectors = new Set();

        for (const lm of state.logicalMonitors) {
            for (const connector of lm.connectors) {
                activeConnectors.add(connector);
                const monitor = monitorByConnector.get(connector);
                if (!monitor || !monitor.currentMode)
                    continue;

                const prev = saved.monitors[connector] ?? {};
                saved.monitors[connector] = {
                    ...prev,
                    modeId: monitor.currentMode.id,
                    scale: lm.scale,
                    transform: lm.transform,
                    colorMode: monitor.colorMode,
                    rgbRange: monitor.rgbRange,
                };
            }
        }

        // Remember extended layout positions whenever 2+ monitors are extended
        if (isExtended) {
            saved.joinLayout = {
                layoutMode: state.layoutMode,
                logicalMonitors: state.logicalMonitors.map(lm => ({
                    x: lm.x,
                    y: lm.y,
                    scale: lm.scale,
                    transform: lm.transform,
                    primary: lm.primary,
                    connectors: [...lm.connectors],
                })),
            };
        }

        // Remember stable auto-detected PC / Secondary roles when 2+ monitors are connected
        if (state.monitors.length >= 2) {
            const connectors = state.monitors.map(m => m.connector);
            const savedPcValid = saved.roles.pc && connectors.includes(saved.roles.pc);
            const savedSecValid = saved.roles.secondary &&
                connectors.includes(saved.roles.secondary) &&
                saved.roles.secondary !== saved.roles.pc;

            if (!savedPcValid || !savedSecValid) {
                const builtin = state.monitors.find(m => m.isBuiltin);
                const primaryLm = state.logicalMonitors.find(lm => lm.primary);
                const primaryConn = primaryLm?.connectors?.[0];

                const pcConn = savedPcValid
                    ? saved.roles.pc
                    : (builtin?.connector ?? primaryConn ?? connectors[0]);
                const secConn = connectors.find(c => c !== pcConn) ?? connectors[1];

                saved.roles = {pc: pcConn, secondary: secConn};
            }
        }

        this._saveSavedPrefs(saved);
    }

    resolveMonitors(state = this._state) {
        if (!state || state.monitors.length === 0)
            return {pc: null, secondary: null, all: []};

        const monitors = state.monitors;
        const byConnector = new Map(monitors.map(m => [m.connector, m]));
        const saved = this._loadSavedPrefs();

        const configuredPc = this._settings.get_string('primary-monitor').trim();
        const configuredSec = this._settings.get_string('secondary-monitor').trim();

        let pc = null;
        if (configuredPc && byConnector.has(configuredPc))
            pc = byConnector.get(configuredPc);
        else if (saved.roles.pc && byConnector.has(saved.roles.pc))
            pc = byConnector.get(saved.roles.pc);
        else
            pc = monitors.find(m => m.isBuiltin) ?? null;

        if (!pc) {
            const primaryLm = state.logicalMonitors.find(lm => lm.primary);
            const primaryConn = primaryLm?.connectors?.[0];
            pc = (primaryConn && byConnector.get(primaryConn)) || monitors[0];
        }

        let secondary = null;
        if (configuredSec && configuredSec !== pc.connector && byConnector.has(configuredSec))
            secondary = byConnector.get(configuredSec);
        else if (saved.roles.secondary &&
            saved.roles.secondary !== pc.connector &&
            byConnector.has(saved.roles.secondary))
            secondary = byConnector.get(saved.roles.secondary);
        else
            secondary = monitors.find(m => m.connector !== pc.connector) ?? null;

        return {pc, secondary, all: monitors};
    }

    detectCurrentMode(state = this._state) {
        if (!state || state.logicalMonitors.length === 0)
            return DisplayMode.JOIN;

        const {pc, secondary} = this.resolveMonitors(state);
        const lms = state.logicalMonitors;

        if (lms.length === 1) {
            const connectors = lms[0].connectors;
            if (connectors.length >= 2)
                return DisplayMode.MIRROR;
            if (connectors.length === 1) {
                if (pc && connectors[0] === pc.connector)
                    return DisplayMode.PC_ONLY;
                if (secondary && connectors[0] === secondary.connector)
                    return DisplayMode.SECONDARY_ONLY;
            }
        }

        return DisplayMode.JOIN;
    }

    async applyMode(mode) {
        // Always fetch fresh state right before applying so serial is never stale
        const state = await this.refreshState();
        if (!state || state.monitors.length < 2) {
            throw new Error('At least two connected displays are required to switch display modes.');
        }

        const {pc, secondary, all} = this.resolveMonitors(state);
        if (!pc || !secondary) {
            throw new Error('Could not resolve primary and secondary displays.');
        }

        const saved = this._loadSavedPrefs();
        const persist = this._settings.get_boolean('persist-config');
        const method = persist ? ConfigMethod.PERSISTENT : ConfigMethod.TEMPORARY;

        switch (mode) {
        case DisplayMode.PC_ONLY:
            await this._applySingleMonitor(state, pc, saved.monitors[pc.connector], method);
            break;

        case DisplayMode.SECONDARY_ONLY:
            await this._applySingleMonitor(state, secondary, saved.monitors[secondary.connector], method);
            break;

        case DisplayMode.MIRROR:
            await this._applyMirror(state, [pc, secondary], saved.monitors, method);
            break;

        case DisplayMode.JOIN:
            await this._applyJoin(state, pc, secondary, all, saved, method);
            break;

        default:
            throw new Error(`Unknown display mode: ${mode}`);
        }
    }

    async _applySingleMonitor(state, monitor, savedPref, method) {
        const mode = pickMonitorMode(monitor, savedPref);
        if (!mode)
            throw new Error(`No valid display mode found for ${monitor.connector}`);

        const scale = pickValidScale(mode, savedPref?.scale);
        const transform = typeof savedPref?.transform === 'number' ? savedPref.transform : 0;
        const options = buildMonitorOptions(monitor, savedPref);

        const logicalMonitors = [[
            0,
            0,
            scale,
            transform,
            true,
            [[monitor.connector, mode.id, options]],
        ]];

        await this._callApplyMonitorsConfig(state, method, logicalMonitors, state.layoutMode);
    }

    async _applyMirror(state, targetMonitors, savedMonitors, method) {
        if (state.supportsMirroring) {
            const mirrorPlan = findBestMirrorConfig(targetMonitors, state.layoutMode);
            if (mirrorPlan) {
                const monitorTuples = mirrorPlan.matchedModes.map(({monitor, mode}) => [
                    monitor.connector,
                    mode.id,
                    buildMonitorOptions(monitor, savedMonitors[monitor.connector]),
                ]);

                const logicalMonitors = [[
                    0,
                    0,
                    mirrorPlan.scale,
                    0,
                    true,
                    monitorTuples,
                ]];

                try {
                    await this._callApplyMonitorsConfig(state, method, logicalMonitors, state.layoutMode);
                    return;
                } catch (err) {
                    console.warn(`[MonitorControl] Direct mirror config failed, falling back to Mutter switch_config: ${err.message}`);
                }
            }
        }

        // Fallback to Mutter's built-in mirror switcher
        const monitorManager = global.backend.get_monitor_manager();
        monitorManager.switch_config(Meta.MonitorSwitchConfigType.ALL_MIRROR);
    }

    async _applyJoin(state, pc, secondary, allMonitors, saved, method) {
        const byConnector = new Map(allMonitors.map(m => [m.connector, m]));

        // Try restoring the last known extended layout if it matches connected monitors
        if (saved.joinLayout?.logicalMonitors?.length >= 2) {
            const savedLms = saved.joinLayout.logicalMonitors;
            const layoutConnectors = savedLms.flatMap(lm => lm.connectors);
            const allPresent = layoutConnectors.length === allMonitors.length &&
                layoutConnectors.every(c => byConnector.has(c));

            if (allPresent) {
                try {
                    const layoutMode = saved.joinLayout.layoutMode ?? state.layoutMode;
                    const normalized = this._normalizeLogicalMonitors(savedLms.map(lm => {
                        const monitorTuples = lm.connectors.map(connector => {
                            const monitor = byConnector.get(connector);
                            const pref = saved.monitors[connector];
                            const mode = pickMonitorMode(monitor, pref);
                            return [
                                connector,
                                mode.id,
                                buildMonitorOptions(monitor, pref),
                            ];
                        });
                        const firstMon = byConnector.get(lm.connectors[0]);
                        const firstPref = saved.monitors[lm.connectors[0]];
                        const firstMode = pickMonitorMode(firstMon, firstPref);
                        const scale = pickValidScale(firstMode, lm.scale);
                        return {
                            x: lm.x,
                            y: lm.y,
                            scale,
                            transform: lm.transform ?? 0,
                            primary: lm.connectors.includes(pc.connector),
                            monitorTuples,
                        };
                    }));

                    await this._callApplyMonitorsConfig(state, method, normalized, layoutMode);
                    return;
                } catch (err) {
                    console.warn(`[MonitorControl] Restoring saved Join layout failed, using side-by-side: ${err.message}`);
                }
            }
        }

        // Clean side-by-side layout: PC screen at (0, 0) primary, Secondary to its right, then any others
        const ordered = [
            pc,
            secondary,
            ...allMonitors.filter(m => m.connector !== pc.connector && m.connector !== secondary.connector),
        ];

        const layoutMode = state.layoutMode;
        const logicalMonitors = [];
        let nextX = 0;

        for (const monitor of ordered) {
            const pref = saved.monitors[monitor.connector];
            const mode = pickMonitorMode(monitor, pref);
            if (!mode)
                continue;

            const scale = pickValidScale(mode, pref?.scale);
            const transform = typeof pref?.transform === 'number' ? pref.transform : 0;
            const options = buildMonitorOptions(monitor, pref);

            logicalMonitors.push([
                nextX,
                0,
                scale,
                transform,
                monitor.connector === pc.connector,
                [[monitor.connector, mode.id, options]],
            ]);

            const {width} = computeLogicalSize(mode, scale, transform, layoutMode);
            nextX += width;
        }

        try {
            await this._callApplyMonitorsConfig(state, method, logicalMonitors, layoutMode);
        } catch (err) {
            console.warn(`[MonitorControl] Direct Join config failed, falling back to Mutter switch_config: ${err.message}`);
            const monitorManager = global.backend.get_monitor_manager();
            monitorManager.switch_config(Meta.MonitorSwitchConfigType.ALL_LINEAR);
        }
    }

    _normalizeLogicalMonitors(entries) {
        let minX = Infinity;
        let minY = Infinity;
        for (const e of entries) {
            if (e.x < minX)
                minX = e.x;
            if (e.y < minY)
                minY = e.y;
        }
        if (!Number.isFinite(minX))
            minX = 0;
        if (!Number.isFinite(minY))
            minY = 0;

        // Ensure exactly one logical monitor is primary
        if (!entries.some(e => e.primary) && entries.length > 0)
            entries[0].primary = true;

        return entries.map(e => [
            e.x - minX,
            e.y - minY,
            e.scale,
            e.transform,
            e.primary,
            e.monitorTuples,
        ]);
    }

    async _callApplyMonitorsConfig(state, method, logicalMonitors, layoutMode) {
        const properties = {};
        if (state.supportsChangingLayoutMode)
            properties['layout-mode'] = GLib.Variant.new_uint32(layoutMode);

        const params = new GLib.Variant(
            '(uua(iiduba(ssa{sv}))a{sv})',
            [state.serial, method, logicalMonitors, properties]
        );

        await new Promise((resolve, reject) => {
            Gio.DBus.session.call(
                DISPLAY_CONFIG_BUS_NAME,
                DISPLAY_CONFIG_OBJECT_PATH,
                DISPLAY_CONFIG_INTERFACE,
                'ApplyMonitorsConfig',
                params,
                null,
                Gio.DBusCallFlags.NO_AUTO_START,
                5000,
                this._cancellable,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                }
            );
        });
    }
}
