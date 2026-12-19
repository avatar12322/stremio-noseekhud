# NoSeekHUD

A [Stremio Enhanced](https://github.com/REVENGE977/stremio-enhanced) plugin that keeps the player HUD (title, seek bar and controls) hidden while you seek with the arrow keys.

## What it does

- **ArrowLeft / ArrowRight** (and **Shift + arrow**) seek without bringing up the title, the seek bar or the control bar.
- **Moving the mouse** shows the HUD exactly as before.
- **Clicking, scrolling, pausing or pressing any other key** also brings back the normal behaviour straight away.
- **Seeking itself is untouched.** The seek step comes from Stremio's own settings (*Settings → Player*), and holding the key still accelerates as usual. Alt + arrow still jumps between chapters, and library progress is recorded as usual.
- Works with Stremio Enhanced's built-in mpv player. It also leaves subtitles, pause, fullscreen and mpv shaders alone.

## Installation

### From the marketplace

Once the plugin is listed in the [registry](https://github.com/REVENGE977/stremio-enhanced-registry), open *Settings → Community Marketplace* in Stremio Enhanced and install **NoSeekHUD**.

### Manually

1. Download `NoSeekHUD.plugin.js` from the [latest release](https://github.com/avatar12322/stremio-noseekhud/releases/latest).
2. In Stremio Enhanced open *Settings*, click **Open Plugins Folder** and put the file there.
3. Reload Stremio Enhanced (Ctrl + R) and enable **NoSeekHUD** in the plugins list.

## Settings

Click the plugin's settings button (*Plugin settings*) in the plugins list. The plugin has one setting:

| Setting | Default | Description |
| --- | --- | --- |
| Hide HUD while seeking with arrow keys | On | Turns the behaviour on or off without reloading. |

## How it works

Stremio Web shows or hides the player HUD with the CSS-module class `overlayHidden` on the player container. An arrow seek shows the HUD twice: the keydown shortcut starts a seek preview, and the keyup handler keeps the HUD visible for 3 seconds. That is why intercepting `keydown` and seeking through mpv directly is not enough. Doing so would also bypass the core's `Seek` action, which keeps library progress correct.

NoSeekHUD does not intercept keys or seek by itself:

1. When an arrow seek starts while the HUD is hidden, it puts a `data-no-seek-hud` attribute on the player container. This runs in the capture phase, before Stremio's own handlers.
2. The attribute reuses Stremio's own `.overlayHidden` rules, copied from the loaded stylesheet, so the HUD looks exactly as hidden as before.
3. React never touches the attribute, so the HUD does not flash when React re-renders.
4. The control bar is also taken out of layout. Stremio then measures it as 0 px and does not lift subtitles above an invisible bar.
5. The attribute is removed on real mouse movement, click, wheel, pause or another key. It is also removed as soon as the player hides the HUD by itself.

## License

[MIT](LICENSE)
