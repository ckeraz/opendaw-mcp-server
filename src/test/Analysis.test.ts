import {describe, expect, it} from "vitest"
import {AudioAnalysis} from "../AudioAnalysis"
import {MidiAnalysis} from "../MidiAnalysis"
import {ProjectAnalysis} from "../ProjectAnalysis"

const sampleRate = 48000
// 120 BPM in 4/4: a bar is two seconds, a 16th an eighth of a second
const options: AudioAnalysis.Options = {
    bars: Array.from({length: 61}, (_, index) => index * 2), steps: Array.from({length: 961}, (_, index) => index * 0.125), firstBar: 1
}
const sine = (seconds: number, hz: number, gain: number): Float32Array =>
    Float32Array.from({length: seconds * sampleRate}, (_, index) => gain * Math.sin(2 * Math.PI * hz * index / sampleRate))

describe("AudioAnalysis.measure", () => {
    it("runs from its source alone, as it does in the studio", () => {
        const measure: typeof AudioAnalysis.measure = new Function(`return ${AudioAnalysis.measure.toString()}`)()
        const tone = sine(1, 440, 0.5)
        expect(measure([tone, tone], sampleRate, options)).toEqual(AudioAnalysis.measure([tone, tone], sampleRate, options))
    })

    it("measures level, crest and correlation of a sine", () => {
        const tone = sine(2, 440, 0.5)
        const report = AudioAnalysis.measure([tone, tone], sampleRate, options)
        expect(report).toMatchObject({seconds: 2, silent: false, peakDb: -6, rmsDb: -9, crestDb: 3, clipped: 0, correlation: 1})
        expect(report.clicks).toEqual([])
        expect(report.bands.lowMid).toBeGreaterThan(80)
        expect(report.levels).toMatchObject([{bar: 1, bars: 1, rmsDb: -9, peakDb: -6}])
    })

    it("measures loudness like BS.1770 for a 997 Hz sine", () => {
        const tone = sine(4, 997, 0.1)
        const {loudness, levels} = AudioAnalysis.measure([tone, tone], sampleRate, options)
        expect(loudness.integrated).toBeCloseTo(-20, 0)
        expect(loudness.shortTermMax).toBeCloseTo(-20, 0)
        expect(levels[0].lufs).toBeCloseTo(-20, 0)
    })

    it("follows a grid whose bars change length", () => {
        const bars = [0, 2, 3, 4], steps = [0, 0.5, 1, 1.5, 2, 2.25, 2.5, 2.75, 3, 3.25, 3.5, 3.75, 4]
        const tone = sine(4, 440, 0.5)
        tone[Math.round(3.3 * sampleRate)] = -0.5
        const report = AudioAnalysis.measure([tone, tone], sampleRate, {bars, steps, firstBar: 5})
        expect(report.levels.map(({bar}) => bar)).toEqual([5, 6, 7])
        expect(report.clicks[0]).toMatchObject({bar: 7, step: 2})
    })

    it("reports silence, clipping, a wide and an inverted signal", () => {
        const silence = new Float32Array(sampleRate)
        expect(AudioAnalysis.measure([silence, silence], sampleRate, options).silent).toBe(true)
        expect(AudioAnalysis.describe(AudioAnalysis.measure([silence, silence], sampleRate, options))).toContain("it is silent")
        const hot = sine(1, 100, 1.5).map(sample => Math.max(-1, Math.min(1, sample)))
        expect(AudioAnalysis.measure([hot, hot], sampleRate, options).clipped).toBeGreaterThan(1000)
        const tone = sine(1, 440, 0.5)
        expect(AudioAnalysis.measure([tone, tone.map(sample => -sample)], sampleRate, options).correlation).toBe(-1)
        expect(Math.abs(AudioAnalysis.measure([tone, sine(1, 660, 0.5)], sampleRate, options).correlation)).toBeLessThan(0.1)
    })

    it("finds a click and says where it is", () => {
        const tone = sine(4, 220, 0.3)
        tone[Math.round(2.5 * sampleRate)] += 0.4
        const {clicks} = AudioAnalysis.measure([tone, tone], sampleRate, options)
        expect(clicks).toHaveLength(1)
        expect(clicks[0]).toMatchObject({seconds: 2.5, bar: 2, step: 5})
        expect(clicks[0].ratio).toBeGreaterThan(50)
        expect(AudioAnalysis.describe(AudioAnalysis.measure([tone, tone], sampleRate, options))).toContain("bar 2 step 5 (2.5 s)")
    })

    it("does not call a sustained bright sound a click", () => {
        const noise = Float32Array.from({length: sampleRate}, (_, index) => 0.3 * Math.sin(index * 1.7) * Math.sin(index * 0.013))
        expect(AudioAnalysis.measure([noise, noise], sampleRate, options).clicks).toEqual([])
    })

    it("places onsets against the 16th grid", () => {
        const burst = (audio: Float32Array, seconds: number): void => {
            const start = Math.round(seconds * sampleRate)
            for (let index = 0; index < 2400; index++) {audio[start + index] = 0.5 * Math.sin(index * 0.3) * (1 - index / 2400)}
        }
        const tight = new Float32Array(sampleRate * 2)
        ;[0.25, 0.5, 1.0, 1.5].forEach(seconds => burst(tight, seconds))
        expect(AudioAnalysis.measure([tight, tight], sampleRate, options).onsets).toMatchObject({count: 4, onGrid: 4})
        const loose = new Float32Array(sampleRate * 2)
        ;[0.29, 0.56, 1.05, 1.55].forEach(seconds => burst(loose, seconds))
        const {onsets} = AudioAnalysis.measure([loose, loose], sampleRate, options)
        expect(onsets.count).toBe(4)
        expect(onsets.onGrid).toBe(0)
        expect(onsets.medianOffsetMs).toBeGreaterThan(30)
    })

    it("groups the level per bar for a long render", () => {
        const long = sine(120, 220, 0.25)
        const {levels} = AudioAnalysis.measure([long, long], sampleRate, options)
        expect(levels).toHaveLength(30)
        expect(levels[1]).toMatchObject({bar: 3, bars: 2})
    })
})

describe("ProjectAnalysis", () => {
    const note = (position: number, pitch: number): MidiAnalysis.Note => ({position, duration: 120, pitch, velocity: 0.8})
    const part = (label: string, instrument: string = "Vaporisateur", plugin: string | null = null, regions: Array<string> = []): ProjectAnalysis.Part =>
        ({uuid: label, label, instrument, plugin, muted: false, regions, notes: []})

    it("guesses drums from names and the drum instrument", () => {
        expect(ProjectAnalysis.isDrums(part("Kick & Snare", "Playfield"))).toBe(true)
        expect(ProjectAnalysis.isDrums(part("ProfBOOM", "Wclap", "ProfBOOM"))).toBe(true)
        expect(ProjectAnalysis.isDrums(part("Track 7", "Wclap", "Synth", ["Drum Specialist"]))).toBe(true)
        expect(ProjectAnalysis.isDrums(part("Strings", "Wclap", "Strings", ["Motif"]))).toBe(false)
    })

    it("counts the notes that start on a 16th", () => {
        expect(ProjectAnalysis.onGrid([note(0, 60), note(240, 60), note(250, 60), note(360, 60)])).toBe(75)
        expect(ProjectAnalysis.onGrid([])).toBe(0)
    })

    it("draws a drum grid and merges blocks that repeat", () => {
        const bar = 3840
        const notes = Array.from({length: 16}, (_, index) => index).flatMap(index => [
            note(index * bar, 36), note(index * bar + 1920, 36), note(index * bar + 960, 38),
            ...(index >= 8 ? [note(index * bar + 2880, 38)] : []), ...(index === 9 ? [note(index * bar + 3600, 42)] : [])
        ])
        expect(ProjectAnalysis.drumGrid(notes, bar, 16)).toEqual([
            {fromBar: 1, toBar: 8, pitch: 36, hits: 16, pattern: "x.......x......."},
            {fromBar: 1, toBar: 8, pitch: 38, hits: 8, pattern: "....x..........."},
            {fromBar: 9, toBar: 16, pitch: 36, hits: 16, pattern: "x.......x......."},
            {fromBar: 9, toBar: 16, pitch: 38, hits: 16, pattern: "....x.......x..."},
            {fromBar: 9, toBar: 16, pitch: 42, hits: 1, pattern: "...............o"}
        ])
        const steady = Array.from({length: 24}, (_, index) => note(index * bar, 36))
        expect(ProjectAnalysis.drumGrid(steady, bar, 24)).toEqual([{fromBar: 1, toBar: 24, pitch: 36, hits: 24, pattern: "x..............."}])
    })

    it("spells the key track's scale from its bit mask", () => {
        expect(ProjectAnalysis.keyTrackNotes({enabled: true, root: 0, scale: 2741})).toBe("C D E F G A B")
        expect(ProjectAnalysis.keyTrackNotes({enabled: true, root: 9, scale: 1453})).toBe("A B C D E F G")
    })
})
