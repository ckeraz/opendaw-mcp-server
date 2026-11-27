import {readFileSync, statSync} from "node:fs"
import {basename, extname, resolve} from "node:path"
import {int, Optional, tryCatch} from "@opendaw/lib-std"
import {MidiFile, MidiImportParts} from "@opendaw/lib-midi"
import {MidiAnalysis} from "./MidiAnalysis"

// Reads a Standard MIDI File from disk into parts (one per track and channel that has notes)
export namespace MidiReference {
    export const MaxBytes = 8 * 1024 * 1024

    export type Loaded = {
        fileName: string
        parts: ReadonlyArray<MidiAnalysis.Part>
        bpm: Optional<number>
        tempoChanges: boolean
        signature: [numerator: int, denominator: int]
        bar: int
    }

    const fail = (message: string): never => {throw new Error(message)}

    export const load = (path: string): Loaded => {
        const absolute = resolve(path)
        if (![".mid", ".midi"].includes(extname(absolute).toLowerCase())) {return fail(`'${path}' is not a .mid or .midi file`)}
        const stats = tryCatch(() => statSync(absolute))
        if (stats.status === "failure" || !stats.value.isFile()) {return fail(`No file at '${absolute}'`)}
        if (stats.value.size > MaxBytes) {return fail(`'${path}' is larger than ${MaxBytes / 1024 / 1024} MB`)}
        const bytes = readFileSync(absolute)
        const decoded = tryCatch(() => MidiFile.decoder(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).decode())
        if (decoded.status === "failure") {return fail(`'${path}' could not be read as a MIDI file: ${String(decoded.error)}`)}
        const format = decoded.value
        const tempo = MidiImportParts.tempoOf(format)
        const signature = format.tracks.flatMap(track => track.signatureEvents)
            .toSorted((first, second) => first.ticks - second.ticks).at(0)
        const numerator = signature?.numerator ?? 4
        const denominator = signature?.denominator ?? 4
        return {
            fileName: basename(absolute),
            parts: MidiImportParts.collect(format).map(({channel, name, notes}) => ({channel, name: name.unwrapOrUndefined(), notes})),
            bpm: tempo.map(({opening}) => opening).unwrapOrUndefined(),
            tempoChanges: tempo.mapOr(({hasChanges}) => hasChanges, false),
            signature: [numerator, denominator],
            bar: Math.round(MidiAnalysis.Quarter * 4 * numerator / denominator)
        }
    }
}
