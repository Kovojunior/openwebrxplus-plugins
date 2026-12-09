# IQ Recorder

Record a slice of the RF spectrum centered on the tuned frequency in OpenWebRX+. Export an IQ WAV for the SDR# Baseband File Player or a SigMF pair for offline analysis. The plugin uses the existing receiver stream and was tested with OpenWebRX+ 1.2.133.

![IQ Recorder showing a finished capture and its export controls](screenshot.webp)

## Install

Copy the entire `iq_recorder` folder into your OpenWebRX+ `plugins/receiver/` directory. Add this line inside the async block in `receiver/init.js`, then reload the receiver page.

```js
await Plugins.load('iq_recorder');
```

## Controls

| Control | What it does |
| --- | --- |
| **IQ** | Opens the recorder window. |
| **Switch to IQ** | Switches the current receiver session to IQ mode so recording can start. |
| **Bandwidth (kHz)** | Sets the requested total width, centered on the tuned frequency. The default 40 kHz means ±20 kHz. The actual width may be reduced near a profile edge or at a lower stream rate. |
| **Start** | Applies the centered filter and starts capturing IQ samples in the browser. |
| **Stop** | Ends the capture and enables the export buttons. Closing the recorder window also stops the capture and keeps it available for export. |
| **Download WAV** | Exports stereo PCM16 with I in the first channel and Q in the second. Open it in SDR# using **Baseband File Player**. |
| **SigMF data** | Downloads the raw complex samples as `.sigmf-data`. |
| **SigMF metadata** | Downloads the matching `.sigmf-meta` JSON with the sample format, rate, center frequency, passband and estimated start time. Keep both SigMF files together with the same base name. |
| **Frequency, sample rate and encoding** | Show the center frequency, the IQ stream rate and whether the source is PCM16 or lossy ADPCM. These are read-only. |
| **Capture progress** | Shows the elapsed time, memory used and actual half-width (± kHz). |

## Notes

- The recorder captures the receiver's filtered IQ stream. At 48 kS/s the default usable recording width is 40 kHz, even when the waterfall shows a wider span. IQ mode pauses FM listening in the same session.
- ADPCM may introduce artifacts before export. A server stream using PCM16 preserves the transmitted samples in either export format.
- Captures are held in browser memory, with a 128 MiB limit (about 11 min 39 s at 48 kS/s). Export before reloading or starting a new capture.
- This plugin was vibe-coded with ChatGPT. Use it at your own discretion.

## License

Original plugin code is under [MIT](LICENSE). Stereo ADPCM framing follows [libcsdr](https://github.com/luarvique/csdr/blob/master/src/lib/adpcm.cpp). See [LICENSE-libcsdr.txt](LICENSE-libcsdr.txt) for the BSD notice.
