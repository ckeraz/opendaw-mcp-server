import {int} from "@opendaw/lib-std"
import {Helpers} from "./Helpers"
import {Png} from "./Png"

// Draws the spectrogram cells with bar lines and numbers, frequency lines and a level strip below
export namespace SpectrogramImage {
    export type Input = {
        image: Helpers.SpectrogramData, bars: ReadonlyArray<number>, fromBar: int, rangeSeconds: number
    }

    const Left = 30, Top = 14, Strip = 48, Gap = 3, Bottom = 2
    const StripFloorDb = -60
    const Palette: ReadonlyArray<[number, number, number]> = [[0, 0, 4], [40, 11, 84], [101, 21, 110], [159, 42, 99],
        [212, 72, 66], [245, 125, 21], [250, 193, 39], [252, 255, 164]]
    // 3x5 glyphs, one row per entry, the highest bit is the left column
    const Glyphs: Record<string, ReadonlyArray<int>> = {
        "0": [7, 5, 5, 5, 7], "1": [2, 6, 2, 2, 7], "2": [7, 1, 7, 4, 7], "3": [7, 1, 3, 1, 7], "4": [5, 5, 7, 1, 1],
        "5": [7, 4, 7, 1, 7], "6": [7, 4, 7, 5, 7], "7": [7, 1, 1, 2, 2], "8": [7, 5, 7, 5, 7], "9": [7, 5, 7, 1, 7],
        "K": [5, 5, 6, 5, 5]
    }

    const colour = (value: number): [number, number, number] => {
        const scaled = Math.min(1, Math.max(0, value)) * (Palette.length - 1)
        const index = Math.min(Palette.length - 2, Math.floor(scaled)), fraction = scaled - index
        const [from, to] = [Palette[index], Palette[index + 1]]
        return [0, 1, 2].map(channel => Math.round(from[channel] + (to[channel] - from[channel]) * fraction)) as [number, number, number]
    }

    export const render = ({image, bars, fromBar, rangeSeconds}: Input): Buffer => {
        const {width, height, minHz, maxHz, seconds, envelope} = image
        const totalWidth = Left + width + 2, totalHeight = Top + height + Gap + Strip + Bottom
        const rgb = new Uint8Array(totalWidth * totalHeight * 3).fill(18)
        const cells = Buffer.from(image.pixels, "base64")
        const set = (x: number, y: number, [red, green, blue]: [number, number, number], alpha: number = 1): void => {
            if (x < 0 || y < 0 || x >= totalWidth || y >= totalHeight) {return}
            const at = (Math.round(y) * totalWidth + Math.round(x)) * 3
            rgb[at] = Math.round(rgb[at] * (1 - alpha) + red * alpha)
            rgb[at + 1] = Math.round(rgb[at + 1] * (1 - alpha) + green * alpha)
            rgb[at + 2] = Math.round(rgb[at + 2] * (1 - alpha) + blue * alpha)
        }
        const text = (value: string, x: number, y: number): void => {
            Array.from(value).forEach((char, index) => (Glyphs[char] ?? []).forEach((bits, row) => {
                for (let column = 0; column < 3; column++) {
                    if ((bits >> (2 - column)) & 1) {
                        for (let dy = 0; dy < 2; dy++) {
                            for (let dx = 0; dx < 2; dx++) {set(x + index * 8 + column * 2 + dx, y + row * 2 + dy, [230, 230, 230])}
                        }
                    }
                }
            }))
        }
        for (let row = 0; row < height; row++) {
            for (let column = 0; column < width; column++) {set(Left + column, Top + row, colour(cells[row * width + column] / 255))}
        }
        const rowOf = (hz: number): number => Top + height - 1 - (height - 1) * Math.log(hz / minHz) / Math.log(maxHz / minHz)
        ;[50, 100, 200, 500, 1000, 2000, 5000, 10000].filter(hz => hz > minHz && hz < maxHz).forEach(hz => {
            const y = rowOf(hz)
            for (let x = Left; x < Left + width; x += 2) {set(x, y, [255, 255, 255], 0.35)}
            const label = hz === 100 ? "100" : hz === 1000 ? "1K" : hz === 10000 ? "10K" : ""
            if (label.length > 0) {text(label, Left - 2 - label.length * 8, y - 5)}
        })
        const xOf = (time: number): number => Left + width * time / seconds
        const barPixels = width * bars[bars.length - 1] / Math.max(1, bars.length - 1) / seconds
        const labelEvery = [1, 2, 4, 8, 16, 32, 64].find(step => barPixels * step >= 28) ?? 128
        bars.forEach((time, index) => {
            if (time >= seconds) {return}
            const x = xOf(time), strong = (fromBar + index - 1) % 4 === 0
            for (let y = Top; y < Top + height + Gap + Strip; y++) {set(x, y, [255, 255, 255], strong ? 0.45 : 0.18)}
            if (index % labelEvery === 0) {text(String(fromBar + index), x + 2, 1)}
        })
        if (rangeSeconds < seconds) {
            const x = xOf(rangeSeconds)
            for (let y = Top; y < Top + height + Gap + Strip; y++) {set(x, y, [80, 220, 255], 0.9)}
        }
        const stripTop = Top + height + Gap
        ;[-12, -24, -36, -48].forEach(db => {
            const y = stripTop + Strip - 1 - (Strip - 1) * (db - StripFloorDb) / -StripFloorDb
            for (let x = Left; x < Left + width; x += 3) {set(x, y, [255, 255, 255], 0.25)}
        })
        envelope.forEach((db, column) => {
            const filled = Math.round((Strip - 1) * Math.min(1, Math.max(0, (db - StripFloorDb) / -StripFloorDb)))
            for (let y = 0; y < filled; y++) {set(Left + column, stripTop + Strip - 1 - y, [150, 200, 140])}
        })
        return Png.encode(totalWidth, totalHeight, rgb)
    }

    export const legend = ({image, bars, fromBar, rangeSeconds}: Input): string => [
        `Spectrogram of ${Math.round(image.seconds * 10) / 10} s, ${image.minHz} Hz to ${Math.round(image.maxHz / 1000)} kHz on a log scale `
        + `(lines at 50, 100, 200, 500 Hz, 1, 2, 5, 10 kHz), colour from ${image.floorDb} dBFS (black) to 0 dBFS (pale yellow).`,
        `Vertical lines are bar starts (brighter every 4 bars), numbered at the top from bar ${fromBar}${
            rangeSeconds < image.seconds ? `; the cyan line at ${Math.round(rangeSeconds * 10) / 10} s ends the range and the rest is the tail` : ""}.`,
        `The green strip below is the RMS level per column from ${StripFloorDb} to 0 dBFS, guides every 12 dB. `
        + `${bars.filter(time => time < image.seconds).length} bars shown.`
    ].join("\n")
}
