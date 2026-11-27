import {describe, expect, it} from "vitest"
import {Helpers} from "../Helpers"

const project = (events: Array<{ position: number, bpm: number, type: string }>, signatures: Array<{ position: number, numerator: number, denominator: number }> = []) => ({
    bpm: 120, timeSignature: {numerator: 4, denominator: 4},
    tempoTrack: {enabled: events.length > 0, events: events.map(({position, bpm, type}) => ({position, bpm, interpolation: {type}}))},
    signatureTrack: {enabled: signatures.length > 0, events: signatures}
})

describe("Helpers.timeline", () => {
    it("keeps a constant tempo without automation", () => {
        const time = Helpers.timeline(project([]))
        expect(time.secondsAt(3840)).toBeCloseTo(2, 9)
        expect(time.barPosition(3)).toBe(7680)
    })

    it("integrates a linear ramp and a jump", () => {
        const time = Helpers.timeline(project([
            {position: 0, bpm: 86, type: "linear"}, {position: 7680, bpm: 172, type: "none"}, {position: 7681, bpm: 86, type: "none"}]))
        const exact = 60 * 7680 / 960 / (172 - 86) * Math.log(172 / 86)
        expect(time.secondsAt(7680)).toBeCloseTo(exact, 4)
        expect(time.secondsAt(7681 + 960) - time.secondsAt(7681)).toBeCloseTo(60 / 86, 6)
        expect(time.bpmAt(3840)).toBeCloseTo(129, 6)
    })

    it("counts bars across a signature change and builds the grid", () => {
        const time = Helpers.timeline(project([], [{position: 3840, numerator: 6, denominator: 8}]))
        expect(time.barPosition(3)).toBe(3840 + 2880)
        const {bars, steps} = time.grid(2, 3)
        expect(bars.slice(0, 3)).toEqual([0, 1.5, 3])
        expect(steps[12]).toBeCloseTo(1.5, 9)
    })

    it("runs from its source alone, as it does in the studio", () => {
        const source: typeof Helpers.timeline = new Function(`return ${Helpers.timeline.toString()}`)()
        expect(source(project([{position: 0, bpm: 60, type: "linear"}, {position: 3840, bpm: 120, type: "none"}])).secondsAt(3840))
            .toBeCloseTo(4 * Math.log(2), 3)
    })
})

describe("Helpers", () => {
    it("sanitizes restruck pitches", () => {
        expect(Helpers.sanitize([
            {position: 0, duration: 960, pitch: 60}, {position: 480, duration: 480, pitch: 60}, {position: 500, duration: 100, pitch: 60}
        ])).toEqual([{position: 0, duration: 460, pitch: 60}, {position: 480, duration: 480, pitch: 60}])
    })

    it("estimates the pitch of a tone", () => {
        const rate = 48000, hz = 440 * Math.pow(2, 0.3 / 12)
        const frame = Float32Array.from({length: rate}, (_, index) =>
            Math.sin(2 * Math.PI * hz * index / rate) + 0.5 * Math.sin(4 * Math.PI * hz * index / rate))
        const pitch = Helpers.pitchOf({frames: [frame], sampleRate: rate, numberOfFrames: rate})
        expect(pitch).toMatchObject({midi: 69, note: "A4"})
        expect(pitch.cents).toBeCloseTo(30, -1)
    })

    it("draws a sine as one bright row", () => {
        const rate = 32000
        const frame = Float32Array.from({length: rate}, (_, index) => 0.5 * Math.sin(2 * Math.PI * 1000 * index / rate))
        const image = Helpers.spectrogram({frames: [frame], sampleRate: rate, numberOfFrames: rate},
            {width: 8, height: 64, minHz: 30, maxHz: 16000, floorDb: -96})
        const pixels = Uint8Array.from(atob(image.pixels), char => char.charCodeAt(0))
        const column = Array.from({length: 64}, (_, row) => pixels[row * 8 + 4])
        const brightest = column.indexOf(Math.max(...column))
        const hz = 30 * Math.pow(16000 / 30, (63 - brightest + 0.5) / 64)
        expect(hz).toBeGreaterThan(900)
        expect(hz).toBeLessThan(1100)
        expect(Math.max(...column)).toBeGreaterThan(200)
    })

    it("builds a prelude that compiles", () => {
        const prelude = Helpers.prelude([{name: "double", source: "value => value * 2"}])
        const run = new Function("PPQN", `${prelude}\nreturn [mcp.double(4), typeof mcp.measure, typeof mcp.place]`)
        expect(run({Quarter: 960})).toEqual([8, "function", "function"])
    })
})
