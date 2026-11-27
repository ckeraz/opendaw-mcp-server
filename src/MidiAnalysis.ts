import {int, Nullable, Optional} from "@opendaw/lib-std"

// Musical summary of the parts of a MIDI file. Positions and durations are ppqn, 960 per quarter note.
export namespace MidiAnalysis {
    export const Quarter = 960
    export const DrumChannel = 9
    // a part that sounds this many notes at once on average plays chords
    const HarmonyPolyphony = 1.6

    export type Note = { position: int, duration: int, pitch: int, velocity: number }
    export type Part = { channel: int, name: Optional<string>, notes: ReadonlyArray<Note> }
    export type Role = "drums" | "bass" | "chords" | "pad" | "lead" | "arp" | "other"

    export type PartSummary = {
        index: int, name: Optional<string>, channel: int, role: Role, notes: int
        lowest: int, highest: int, median: int
        polyphony: number, notesPerBar: number, meanBeats: number, firstBar: int, lastBar: int
    }

    // `alternative` names a key that fits almost as well, usually the relative major or minor
    // `fit` is the share of the weighted note time that lies inside the key's scale (0 to 1)
    export type Key = { root: int, mode: "major" | "minor", name: string, alternative: Nullable<string>, fit: number }
    export type Section = { fromBar: int, toBar: int, parts: ReadonlyArray<int> }

    export type Result = {
        bar: int, bars: int
        parts: ReadonlyArray<PartSummary>
        key: Nullable<Key>
        chords: ReadonlyArray<string>
        sections: ReadonlyArray<Section>
    }

    const NoteNames = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const
    // Krumhansl-Kessler key profiles
    const MajorProfile = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
    const MinorProfile = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
    const MajorScale = [0, 2, 4, 5, 7, 9, 11]
    const ChordShapes: ReadonlyArray<[suffix: string, tones: ReadonlyArray<int>]> = [
        ["", [0, 4, 7]], ["m", [0, 3, 7]], ["dim", [0, 3, 6]], ["aug", [0, 4, 8]], ["sus4", [0, 5, 7]], ["sus2", [0, 2, 7]],
        ["7", [0, 4, 7, 10]], ["maj7", [0, 4, 7, 11]], ["m7", [0, 3, 7, 10]], ["m7b5", [0, 3, 6, 10]]
    ]

    export const noteName = (pitchClass: int): string => NoteNames[((pitchClass % 12) + 12) % 12]

    const isDrums = ({channel}: Part): boolean => channel === DrumChannel
    const endOf = ({position, duration}: Note): int => position + duration
    const median = (values: ReadonlyArray<number>): number => values.toSorted((first, second) => first - second)[values.length >> 1]

    // average number of notes sounding at once, over the time anything sounds
    const polyphonyOf = (notes: ReadonlyArray<Note>): number => {
        const edges = notes.flatMap(note => [[note.position, 1], [endOf(note), -1]])
            .toSorted(([firstTime, firstDelta], [secondTime, secondDelta]) => firstTime - secondTime || firstDelta - secondDelta)
        let active = 0, last = 0, sounding = 0, weighted = 0
        for (const [time, delta] of edges) {
            if (active > 0) {
                sounding += time - last
                weighted += (time - last) * active
            }
            active += delta
            last = time
        }
        return sounding === 0 ? 0 : weighted / sounding
    }

    const roleOf = (part: Part, medianPitch: int, polyphony: number, notesPerBar: number, meanBeats: number): Role => {
        if (isDrums(part)) {return "drums"}
        if (medianPitch < 50 && polyphony < 1.6) {return "bass"}
        if (polyphony >= 2.0) {return meanBeats >= 2.0 ? "pad" : "chords"}
        if (polyphony < 1.25 && notesPerBar >= 8 && meanBeats <= 0.5) {return "arp"}
        return medianPitch >= 55 ? "lead" : "other"
    }

    const summarise = (part: Part, index: int, bar: int): PartSummary => {
        const {notes, channel, name} = part
        const pitches = notes.map(note => note.pitch)
        const first = Math.min(...notes.map(note => note.position))
        const last = Math.max(...notes.map(endOf))
        const firstBar = Math.floor(first / bar) + 1
        const lastBar = Math.max(firstBar, Math.ceil(last / bar))
        const polyphony = polyphonyOf(notes)
        const notesPerBar = notes.length / (lastBar - firstBar + 1)
        const meanBeats = notes.reduce((sum, note) => sum + note.duration, 0) / notes.length / Quarter
        const medianPitch = median(pitches)
        return {
            index, name, channel, notes: notes.length, role: roleOf(part, medianPitch, polyphony, notesPerBar, meanBeats),
            lowest: Math.min(...pitches), highest: Math.max(...pitches), median: medianPitch,
            polyphony, notesPerBar, meanBeats, firstBar, lastBar
        }
    }

    const rotate = (weights: ReadonlyArray<number>, root: int): Array<number> =>
        weights.map((_, pitchClass) => weights[(pitchClass + root) % 12])

    const correlation = (first: ReadonlyArray<number>, second: ReadonlyArray<number>): number => {
        const meanFirst = first.reduce((sum, value) => sum + value, 0) / first.length
        const meanSecond = second.reduce((sum, value) => sum + value, 0) / second.length
        let cross = 0, squareFirst = 0, squareSecond = 0
        first.forEach((value, index) => {
            cross += (value - meanFirst) * (second[index] - meanSecond)
            squareFirst += (value - meanFirst) ** 2
            squareSecond += (second[index] - meanSecond) ** 2
        })
        return squareFirst === 0 || squareSecond === 0 ? 0 : cross / Math.sqrt(squareFirst * squareSecond)
    }

    // Every part counts the same however many notes it has, a part that plays chords counts double: one busy
    // bass line must not outvote the harmony
    const keyOf = (pitched: ReadonlyArray<Part>): Nullable<Key> => {
        const weights = new Array<number>(12).fill(0)
        pitched.forEach(({notes}) => {
            const total = notes.reduce((sum, note) => sum + note.duration, 0)
            const share = (polyphonyOf(notes) >= HarmonyPolyphony ? 2 : 1) / Math.max(1, total)
            notes.forEach(note => weights[note.pitch % 12] += note.duration * share)
        })
        if (weights.filter(weight => weight > 0).length < 3) {return null}
        const total = weights.reduce((sum, weight) => sum + weight, 0)
        // first the major scale that leaves the least outside, then major against its relative minor by their tonics
        const outside = Array.from({length: 12}, (_, root) =>
            total - MajorScale.reduce((sum, step) => sum + weights[(root + step) % 12], 0))
        const least = Math.min(...outside)
        const candidates = outside.flatMap((weight, root) => weight <= least + total * 0.02 ? [root] : []).flatMap(root => [
            {root, mode: "major" as const, score: correlation(rotate(weights, root), MajorProfile)},
            {root: (root + 9) % 12, mode: "minor" as const, score: correlation(rotate(weights, (root + 9) % 12), MinorProfile)}
        ]).toSorted((first, second) => second.score - first.score)
        const [{root, mode, score}, runnerUp] = candidates
        return {
            root, mode, name: `${noteName(root)} ${mode}`,
            alternative: score - runnerUp.score < 0.1 ? `${noteName(runnerUp.root)} ${runnerUp.mode}` : null,
            fit: 1.0 - outside[mode === "major" ? root : (root + 3) % 12] / total
        }
    }

    // weight of each pitch class sounding inside [from, to), and the pitch class of the lowest note there
    const barContent = (pitched: ReadonlyArray<Note>, from: int, to: int): { weights: Array<number>, lowest: Nullable<int> } => {
        const weights = new Array<number>(12).fill(0)
        let lowestPitch = Number.POSITIVE_INFINITY
        pitched.forEach(note => {
            const overlap = Math.min(endOf(note), to) - Math.max(note.position, from)
            if (overlap <= 0) {return}
            weights[note.pitch % 12] += overlap
            lowestPitch = Math.min(lowestPitch, note.pitch)
        })
        return {weights, lowest: Number.isFinite(lowestPitch) ? lowestPitch % 12 : null}
    }

    // A chord needs a part that plays chords in that bar. With a single line only, the lowest note is named
    const chordOf = (harmony: ReadonlyArray<Note>, pitched: ReadonlyArray<Note>, from: int, to: int): string => {
        const {lowest} = barContent(pitched, from, to)
        if (lowest === null) {return "-"}
        const {weights} = barContent(harmony, from, to)
        const total = weights.reduce((sum, weight) => sum + weight, 0)
        const present = weights.map(weight => total > 0 && weight / total >= 0.05)
        if (present.filter(Boolean).length < 3) {return `${noteName(lowest)} (bass note)`}
        let best = {name: "-", score: Number.NEGATIVE_INFINITY}
        for (let root = 0; root < 12; root++) {
            for (const [suffix, tones] of ChordShapes) {
                const pitchClasses = tones.map(tone => (root + tone) % 12)
                const inside = pitchClasses.reduce((sum, pitchClass) => sum + weights[pitchClass], 0)
                const missing = pitchClasses.filter(pitchClass => !present[pitchClass]).length
                const score = (2 * inside - total) / total - 0.25 * missing + (root === lowest ? 0.15 : 0) - 0.01 * tones.length
                if (score > best.score) {best = {name: `${noteName(root)}${suffix}`, score}}
            }
        }
        return best.name
    }

    const sectionsOf = (parts: ReadonlyArray<Part>, bar: int, bars: int): ReadonlyArray<Section> => {
        const active = parts.map(part => {
            const mask = new Array<boolean>(bars).fill(false)
            part.notes.forEach(note => {
                const last = Math.min(bars - 1, Math.floor((Math.max(endOf(note), note.position + 1) - 1) / bar))
                for (let index = Math.floor(note.position / bar); index <= last; index++) {mask[index] = true}
            })
            // a single silent bar inside a part does not end its section
            return mask.map((value, index) => value || (index > 0 && index < bars - 1 && mask[index - 1] && mask[index + 1]))
        })
        const keys = Array.from({length: bars}, (_, index) => active.flatMap((mask, part) => mask[index] ? [part] : []))
        const sections: Array<{ fromBar: int, toBar: int, parts: ReadonlyArray<int> }> = []
        keys.forEach((partsInBar, index) => {
            const previous = sections.at(-1)
            if (previous !== undefined && previous.parts.join(",") === partsInBar.join(",")) {
                previous.toBar = index + 1
            } else {
                sections.push({fromBar: index + 1, toBar: index + 1, parts: partsInBar})
            }
        })
        return sections
    }

    export const analyse = (parts: ReadonlyArray<Part>, bar: int): Result => {
        const sounding = parts.filter(part => part.notes.length > 0)
        const summaries = parts.flatMap((part, index) => part.notes.length > 0 ? [summarise(part, index, bar)] : [])
        const bars = Math.max(0, ...summaries.map(summary => summary.lastBar))
        const pitchedParts = sounding.filter(part => !isDrums(part))
        const pitched = pitchedParts.flatMap(part => part.notes)
        const harmony = pitchedParts.filter(part => polyphonyOf(part.notes) >= HarmonyPolyphony).flatMap(part => part.notes)
        return {
            bar, bars, parts: summaries, key: keyOf(pitchedParts),
            chords: Array.from({length: bars}, (_, index) => chordOf(harmony, pitched, index * bar, (index + 1) * bar)),
            sections: sectionsOf(parts, bar, bars)
        }
    }
}
