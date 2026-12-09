# Tone Decoder

Browser-based CTCSS and DCS decoder for OpenWebRX+. 

![Tone Decoder showing a locked 123.0 Hz CTCSS tone](screenshot.webp)

## Install

Copy this folder to `htdocs/plugins/receiver/` or to `receiver/` in your Docker plugins volume. Inside the async block in `receiver/init.js`, add:

```js
await Plugins.load('tone_decoder');
```

Force reload the page (Shift + F5). It should show up as a plugin button named **TONE**.

## Notes
At the time of writing this plugin, version OpenWebRX+ V1.2.133 uses a special de-emphasis filter in NFM mode. This filter partially removes low frequencies where CTCSS and DCS codes can be found. You see, this plugin still works OK but it does struggle a bit in weak signals and CTCSS codes 1-6. 

This plugin was vibe-coded with ChatGPT. Use it at your own discretion.

## Licence
Inspired by [TOLYANDR's CTCSS Decoder](https://github.com/TOLYANDR/CTCSS-Decoder-Plugin-OpenWebRX-). Original Tone Decoder code is under [MIT](LICENSE). The [csdr](https://github.com/luarvique/csdr/blob/83cb7434e3528441362b02d3d5cd7a88b54a7f6f/src/lib/predefined.h) coefficients retain their BSD notice in `nfm_equalizer.js`.