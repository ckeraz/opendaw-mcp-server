import {z} from "zod"
import {int, isDefined} from "@opendaw/lib-std"
import {MidiAnalysis} from "./MidiAnalysis"

// The open project's notes as parts for MidiAnalysis, and what a MIDI file does not need: which parts are drums,
// how they sit on the grid
export namespace ProjectAnalysis {
    export const Notes = z.object({
        bpm: z.number(), numerator: z.number(), denominator: z.number(), bar: z.number(),
        key: z.object({enabled: z.boolean(), root: z.number(), scale: z.number()}),
        parts: z.array(z.object({
            uuid: z.string(), label: z.string(), instrument: z.string(), plugin: z.string().nullable(), muted: z.boolean(),
            regions: z.array(z.string()),
            notes: z.array(z.tuple([z.number(), z.number(), z.number(), z.number()]))
        }))
    })

    export type Notes = z.infer<typeof Notes>
    export type Part = Notes["parts"][number]
    export type DrumRow = { fromBar: int, toBar: int, pitch: int, hits: int, pattern: string }

    export const Step = MidiAnalysis.Quarter / 4
    const DrumWords = /drum|perc|kit\b|beat|break|boom|808|909|tapa|playfield/i

    // a guess from the names, the caller can name the drum parts instead
    export const isDrums = ({label, instrument, plugin, regions}: Part): boolean =>
        instrument === "Playfield" || DrumWords.test([label, plugin ?? "", ...regions].join(" "))

    export const toParts = (parts: ReadonlyArray<Part>, drums: ReadonlyArray<boolean>): ReadonlyArray<MidiAnalysis.Part> =>
        parts.map(({label, notes}, index) => ({
            channel: drums[index] ? MidiAnalysis.DrumChannel : 0, name: label,
            notes: notes.map(([position, duration, pitch, velocity]) => ({position, duration, pitch, velocity}))
        }))

    // percent of the notes that start within `tolerance` ppqn of a 16th
    export const onGrid = (notes: ReadonlyArray<MidiAnalysis.Note>, tolerance: int = 12): int => notes.length === 0 ? 0
        : Math.round(100 * notes.filter(({position}) => Math.abs(position - Math.round(position / Step) * Step) <= tolerance).length / notes.length)

    // Per block of bars and pitch, one character per 16th: x hit in at least half of the bars, o in fewer, . never.
    // Consecutive blocks with the same patterns are merged.
    export const drumGrid = (notes: ReadonlyArray<MidiAnalysis.Note>, bar: int, bars: int,
                             blockBars: int = 8, maxPitches: int = 6): ReadonlyArray<DrumRow> => {
        const steps = Math.max(1, Math.round(bar / Step))
        const totals = new Map<int, int>()
        notes.forEach(({pitch}) => totals.set(pitch, (totals.get(pitch) ?? 0) + 1))
        const pitches = Array.from(totals).sort(([, first], [, second]) => second - first).slice(0, maxPitches)
            .map(([pitch]) => pitch).sort((first, second) => first - second)
        const blocks: Array<{ fromBar: int, toBar: int, rows: Array<DrumRow> }> = []
        for (let first = 0; first < bars; first += blockBars) {
            const length = Math.min(blockBars, bars - first)
            const rows = pitches.flatMap((pitch): Array<DrumRow> => {
                const counts = new Array<int>(steps).fill(0)
                let hits = 0
                notes.forEach(note => {
                    const index = Math.floor(note.position / bar)
                    if (note.pitch !== pitch || index < first || index >= first + length) {return}
                    counts[Math.min(steps - 1, Math.round((note.position - index * bar) / Step) % steps)]++
                    hits++
                })
                return hits === 0 ? [] : [{
                    fromBar: first + 1, toBar: first + length, pitch, hits,
                    pattern: counts.map(count => count === 0 ? "." : count * 2 >= length ? "x" : "o").join("")
                }]
            })
            const previous = blocks.at(-1)
            const same = isDefined(previous) && previous.rows.length === rows.length
                && previous.rows.every((row, index) => row.pitch === rows[index].pitch && row.pattern === rows[index].pattern)
            if (same) {
                previous.toBar = first + length
                previous.rows.forEach((row, index) => {
                    row.toBar = first + length
                    row.hits += rows[index].hits
                })
            } else {
                blocks.push({fromBar: first + 1, toBar: first + length, rows})
            }
        }
        return blocks.flatMap(block => block.rows)
    }

    const ScaleSteps = 12

    // the key track's scale is a bit mask of the semitones above the root
    export const keyTrackNotes = ({root, scale}: Notes["key"]): string =>
        Array.from({length: ScaleSteps}, (_, step) => step).filter(step => (scale >> step & 1) === 1)
            .map(step => MidiAnalysis.noteName(root + step)).join(" ")
}
