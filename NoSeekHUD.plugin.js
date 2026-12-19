/**
 * @name NoSeekHUD
 * @description Keeps the player HUD (title, seek bar, controls) hidden while seeking with the arrow keys. Seeking itself stays fully native (seek step from Stremio settings, Shift, hold, Alt+arrow chapters); moving the mouse shows the HUD as usual.
 * @version 1.1.1
 * @author avatar12322
 * @updateUrl https://raw.githubusercontent.com/avatar12322/stremio-noseekhud/refs/heads/main/NoSeekHUD.plugin.js
 * @source https://github.com/avatar12322/stremio-noseekhud
 * @license MIT
 */

/*
 * How the stock player decides to show the HUD (Stremio Web, routes/Player/Player.js):
 *
 *   overlayHidden = keyboardSeekTime === null && immersed && !casting
 *                   && paused === false && !menusOpen
 *
 *   <div className={classnames(styles['player-container'], { [styles['overlayHidden']]: overlayHidden })}>
 *
 * The stylesheet hides the HUD only through that class: with `.overlayHidden` the
 * control-bar, menu, nav-bar (title) and side-drawer-button layers get `opacity: 0`
 * (200 ms transition) and the container gets `cursor: none`.
 *
 * An arrow seek makes the HUD visible in two independent places:
 *   1. keydown (ShortcutsProvider, `document` listener) -> seekForward/seekBackward
 *      -> setImmersed(false) and a non-null keyboardSeekTime (seek preview);
 *   2. keyup (Player, `window` listener) for ArrowLeft/ArrowRight
 *      -> setImmersed(false) + setImmersedDebounced(true) (3 s).
 * Swallowing keydown and seeking through mpv directly is therefore not enough
 * (the keyup path still shows the HUD), and it would also bypass the core's
 * Player `Seek` action that keeps the library progress correct.
 *
 * This plugin does not touch keys or seeking. When an arrow seek starts while the
 * HUD is hidden, it synchronously (capture phase, before Stremio's own handlers)
 * puts a `data-no-seek-hud` attribute on the player container. The attribute
 * reuses Stremio's own `.overlayHidden` rules (mirrored from the loaded
 * stylesheet), so the HUD stays exactly as hidden as before; React never touches
 * that attribute, so its re-render cannot flash the HUD. The control bar is also
 * taken out of layout (display: none) so Stremio measures it as 0 px high and
 * does not lift HTML subtitles above an invisible bar. The plugin lets go as soon
 * as the user does anything else (real mouse movement, click, wheel, another key,
 * pause) or as soon as the player itself hides the HUD again.
 */

(function () {
    "use strict";

    if (window.__NoSeekHUD) {
        return;
    }

    const VERSION = "1.1.1";
    const api = typeof StremioEnhancedAPI !== "undefined" ? StremioEnhancedAPI : window.StremioEnhancedAPI;

    const ATTR = "data-no-seek-hud";
    const STYLE_ID = "no-seek-hud-style";

    // CSS-module class prefixes of Stremio Web's player (styles['player-container'], styles['overlayHidden']).
    const CONTAINER_CLASS_RE = /^player-container-[\w-]+$/;
    const HIDDEN_CLASS_RE = /^overlayHidden-[\w-]+$/;
    const HIDDEN_IN_SELECTOR_RE = /\.overlayHidden-[\w-]+/;
    const HIDDEN_IN_SELECTOR_RE_ALL = /\.overlayHidden-[\w-]+/g;

    // Used only if the stock rules cannot be read from the stylesheet. Same layers as
    // Stremio Web's `.overlayHidden` rules (routes/Player/styles.less).
    const FALLBACK_CSS = [
        `[class*="player-container-"][${ATTR}]{cursor:none}`,
        `[class*="player-container-"][${ATTR}] [class*="control-bar-layer-"],` +
            `[class*="player-container-"][${ATTR}] [class*="menu-layer-"],` +
            `[class*="player-container-"][${ATTR}] [class*="nav-bar-layer-"]:not(:focus-within),` +
            `[class*="player-container-"][${ATTR}] [class*="side-drawer-button-layer-"]{opacity:0;transition:opacity 200ms}`,
    ];
    // Stremio sizes the HTML-subtitle offset from the control bar's bounding box while it
    // thinks the HUD is visible; taking the bar out of layout keeps subtitles where they are.
    const LAYOUT_CSS = `[class*="player-container-"][${ATTR}] [class*="control-bar-layer-"]{display:none !important}`;

    // Keys that Stremio Web binds to seekForward / seekBackward (shortcuts.json),
    // as normalized by its keyboard helper (KEY_MAP maps "Left"/"Right" too).
    const SEEK_KEYS = new Set(["ArrowLeft", "ArrowRight", "Left", "Right"]);
    const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "CapsLock", "NumLock", "ScrollLock", "Fn"]);

    const state = {
        enabled: true,
        active: false,
        container: null,
        observer: null,
        styleSource: null,
        lastScreenX: null,
        lastScreenY: null,
        activations: 0,
        lastEndReason: null,
    };

    function log(message) {
        try {
            api && api.logger && api.logger.info(message);
        } catch (_) {
            /* logging must never break the player */
        }
    }

    function isPlayerRoute() {
        const hash = window.location.hash || "";
        return hash.startsWith("#/player") || hash.includes("/player/");
    }

    function findClass(element, re) {
        if (!element || !element.classList) return null;
        for (const token of element.classList) {
            if (re.test(token)) return token;
        }
        return null;
    }

    function getPlayerContainer() {
        const candidates = document.querySelectorAll('[class*="player-container-"]');
        for (const element of candidates) {
            if (findClass(element, CONTAINER_CLASS_RE)) return element;
        }
        return null;
    }

    function mirrorOverlayHiddenRules() {
        const out = [];
        const visit = (rules, wrap) => {
            for (const rule of rules) {
                if (rule.type === CSSRule.STYLE_RULE && HIDDEN_IN_SELECTOR_RE.test(rule.selectorText)) {
                    const selector = rule.selectorText.replace(HIDDEN_IN_SELECTOR_RE_ALL, `[${ATTR}]`);
                    out.push(wrap(`${selector}{${rule.style.cssText}}`));
                } else if (rule.type === CSSRule.MEDIA_RULE && rule.cssRules) {
                    visit(rule.cssRules, (css) => wrap(`@media ${rule.conditionText}{${css}}`));
                }
            }
        };
        for (const sheet of Array.from(document.styleSheets)) {
            let rules = null;
            try {
                rules = sheet.cssRules;
            } catch (_) {
                continue; // cross-origin sheet
            }
            if (rules) visit(rules, (css) => css);
        }
        return out;
    }

    function ensureStyle() {
        if (state.styleSource === "mirrored" && document.getElementById(STYLE_ID)) return;
        const mirrored = mirrorOverlayHiddenRules();
        state.styleSource = mirrored.length ? "mirrored" : "fallback";
        const css = (mirrored.length ? mirrored : FALLBACK_CSS).concat(LAYOUT_CSS).join("\n");
        let style = document.getElementById(STYLE_ID);
        if (!style) {
            style = document.createElement("style");
            style.id = STYLE_ID;
            (document.head || document.documentElement).appendChild(style);
        }
        style.textContent = css;
    }

    function isSeekShortcut(event) {
        if (!SEEK_KEYS.has(event.key) && event.code !== "ArrowLeft" && event.code !== "ArrowRight") return false;
        // Stremio binds plain and Shift+arrow; Ctrl/Meta/Alt combos are not seek shortcuts
        // (Alt+arrow is Stremio Enhanced's chapter jump, which never shows the HUD).
        return !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing;
    }

    function isArrowLeftRight(event) {
        return SEEK_KEYS.has(event.key) || event.code === "ArrowLeft" || event.code === "ArrowRight";
    }

    function onContainerMutation() {
        if (!state.active) return;
        const container = state.container;
        if (!container || !container.isConnected) {
            deactivate("container-removed");
            return;
        }
        // React only rewrites className when overlayHidden flips; once it is back,
        // the stock rules hide the HUD by themselves and the plugin can step aside.
        if (findClass(container, HIDDEN_CLASS_RE)) deactivate("player-hid-hud");
    }

    function activate(container) {
        ensureStyle();
        state.active = true;
        state.container = container;
        state.activations += 1;
        container.setAttribute(ATTR, "");
        if (!state.observer) {
            state.observer = new MutationObserver(onContainerMutation);
        }
        state.observer.observe(container, { attributes: true, attributeFilter: ["class"] });
    }

    function deactivate(reason) {
        if (!state.active) return;
        state.active = false;
        state.lastEndReason = reason;
        if (state.observer) state.observer.disconnect();
        if (state.container) state.container.removeAttribute(ATTR);
        state.container = null;
    }

    function onKeyDown(event) {
        if (!state.enabled || !isPlayerRoute()) {
            if (state.active) deactivate("disabled-or-left-player");
            return;
        }

        if (isSeekShortcut(event)) {
            if (state.active) {
                if (state.container && state.container.isConnected) return;
                deactivate("container-removed");
            }
            const container = getPlayerContainer();
            // Only intervene when the HUD is hidden right now, so the HUD that the
            // seek would bring up is the only thing that gets suppressed.
            if (container && findClass(container, HIDDEN_CLASS_RE)) activate(container);
            return;
        }

        if (!state.active) return;
        if (MODIFIER_KEYS.has(event.key)) return; // e.g. pressing Shift before Shift+Arrow
        if (isArrowLeftRight(event)) return; // Alt/Ctrl+arrow (chapter jump) do not show the HUD
        deactivate("key:" + (event.code || event.key));
    }

    function onMouseMove(event) {
        const moved =
            event.movementX !== 0 ||
            event.movementY !== 0 ||
            (state.lastScreenX !== null && (event.screenX !== state.lastScreenX || event.screenY !== state.lastScreenY));
        state.lastScreenX = event.screenX;
        state.lastScreenY = event.screenY;
        // Chromium sends position-less "fake" mousemove events after layout changes;
        // those have no movement and must not bring the HUD back.
        if (state.active && moved) deactivate("mouse-move");
    }

    function onPointerAction(event) {
        if (state.active) deactivate(event.type);
    }

    function onRouteChange() {
        if (state.active && !isPlayerRoute()) deactivate("left-player");
    }

    function applySettings(settings) {
        if (!settings || typeof settings !== "object") return;
        if (Object.prototype.hasOwnProperty.call(settings, "enabled")) {
            state.enabled = settings.enabled !== false && settings.enabled !== "false";
            if (!state.enabled) deactivate("disabled");
        }
    }

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousemove", onMouseMove, { capture: true, passive: true });
    window.addEventListener("mousedown", onPointerAction, { capture: true, passive: true });
    window.addEventListener("wheel", onPointerAction, { capture: true, passive: true });
    window.addEventListener("touchstart", onPointerAction, { capture: true, passive: true });
    window.addEventListener("hashchange", onRouteChange);
    window.addEventListener("popstate", onRouteChange);

    try {
        if (api && api.player && typeof api.player.on === "function") {
            api.player.on("pause", () => deactivate("paused"));
            api.player.on("ended", () => deactivate("ended"));
        }
    } catch (_) {
        /* player events are optional; key/mouse handling covers the common cases */
    }

    try {
        if (api && typeof api.registerSettings === "function") {
            api.registerSettings([
                {
                    key: "enabled",
                    type: "toggle",
                    label: "Hide HUD while seeking with arrow keys",
                    description:
                        "When on, ArrowLeft/ArrowRight (and Shift+arrow) seek without showing the title, seek bar and controls. " +
                        "The seek step still comes from Stremio's settings. Move the mouse to show the HUD.",
                    defaultValue: true,
                },
            ]).catch((err) => log("NoSeekHUD: registerSettings failed: " + err));
        }
        if (api && typeof api.getSetting === "function") {
            Promise.resolve(api.getSetting("enabled"))
                .then((value) => {
                    if (value !== undefined && value !== null) applySettings({ enabled: value });
                })
                .catch(() => {});
        }
        if (api && typeof api.onSettingsSaved === "function") {
            api.onSettingsSaved(applySettings);
        }
    } catch (err) {
        log("NoSeekHUD: settings unavailable: " + err);
    }

    window.__NoSeekHUD = {
        version: VERSION,
        get enabled() {
            return state.enabled;
        },
        get active() {
            return state.active;
        },
        get activations() {
            return state.activations;
        },
        get lastEndReason() {
            return state.lastEndReason;
        },
        get styleSource() {
            return state.styleSource;
        },
    };

    log("NoSeekHUD " + VERSION + " loaded");
})();
