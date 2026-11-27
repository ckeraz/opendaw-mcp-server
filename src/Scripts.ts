import {z} from "zod"
import {Func, int, isDefined, JSONObject, Nullable, Optional} from "@opendaw/lib-std"
import {AudioAnalysis} from "./AudioAnalysis"

// JavaScript that runs in the studio's script worker. Only importParts edits the project.
export namespace Scripts {
    const withArguments = (args: JSONObject, body: string): string => `const args = ${JSON.stringify(args)};\n${body}`

    // `presetParameters` maps a CLAP id to the id of the plugin's preset parameter, whose value the summary reports
    export const summary = (presetParameters: Record<string, int>): string => withArguments({presetParameters}, `
if (!await openDAW.hasProject()) {return {open: false}}
const presetOf = instrument => {
    const parameter = args.presetParameters[instrument.plugin?.clapId ?? ""]
    if (parameter === undefined) {return {}}
    const found = instrument.parameters.find(({id}) => id === parameter)
    return found === undefined ? {} : {preset: found.value}
}
const project = await openDAW.getProject()
const describeRegion = (region, type) => ({
    uuid: region.uuid, label: region.label, position: region.position, duration: region.duration, mute: region.mute,
    ...(type === "notes" ? {notes: region.events.length} : {})
})
const describeTrack = track => ({
    uuid: track.uuid, type: track.type, index: track.index, enabled: track.enabled,
    regions: track.regions.map(region => describeRegion(region, track.type)), clips: track.clips.length
})
const describeUnit = unit => ({
    uuid: unit.uuid, kind: unit.kind, label: unit.label, index: unit.index,
    mute: unit.mute, solo: unit.solo, volume: unit.volume, panning: unit.panning,
    instrument: unit.kind === "instrument" ? {
        type: unit.instrument.key, label: unit.instrument.label,
        ...(unit.instrument.key === "Wclap" ? {plugin: unit.instrument.plugin?.clapId ?? null, ...presetOf(unit.instrument)} : {})
    } : null,
    midiEffects: unit.midiEffects.map(effect => effect.key),
    audioEffects: unit.audioEffects.map(effect => effect.key),
    tracks: unit.tracks.map(describeTrack)
})
const {numerator, denominator} = project.timeSignature
return {
    open: true, name: project.name, bpm: project.bpm, timeSignature: {numerator, denominator},
    duration: project.duration, ppqnPerQuarter: PPQN.Quarter, ppqnPerBar: PPQN.fromSignature(numerator, denominator),
    key: {enabled: project.keyTrack.enabled, root: project.keyTrack.root, scale: project.keyTrack.scale},
    audioUnits: project.audioUnits.map(describeUnit)
}`)

    // every instrument's notes at their place in the song: regions that are not muted, loops unrolled
    export const ProjectNotes = `
const project = await openDAW.getProject()
const {numerator, denominator} = project.timeSignature
const parts = project.audioUnits.filter(unit => unit.kind === "instrument").map(unit => {
    const regions = unit.noteTracks.filter(track => track.enabled).flatMap(track => track.regions.filter(region => !region.mute))
    const notes = []
    regions.forEach(region => {
        const loop = region.loopDuration > 0 ? region.loopDuration : region.duration
        region.events.forEach(event => {
            if (event.position >= loop) {return}
            for (let start = event.position - region.loopOffset; start < region.duration && notes.length < 40000; start += loop) {
                if (start < 0) {continue}
                notes.push([region.position + start, Math.min(event.duration, region.duration - start), event.pitch,
                    Math.round(event.velocity * 100) / 100])
            }
        })
    })
    notes.sort((first, second) => first[0] - second[0] || first[2] - second[2])
    return {
        uuid: unit.uuid, label: unit.label, instrument: unit.instrument.key,
        plugin: unit.instrument.key === "Wclap" ? unit.instrument.plugin?.name ?? unit.instrument.plugin?.clapId ?? null : null,
        muted: unit.mute, regions: regions.map(region => region.label), notes
    }
})
return {
    bpm: project.bpm, numerator, denominator, bar: PPQN.fromSignature(numerator, denominator),
    key: {enabled: project.keyTrack.enabled, root: project.keyTrack.root, scale: project.keyTrack.scale}, parts
}`

    export type RenderArguments = {
        units: ReadonlyArray<string>, fromBar: Nullable<int>, toBar: Nullable<int>, master: boolean, sends: boolean, tail: number
    }

    export const Range = z.object({fromBar: z.number(), toBar: z.number(), rangeSeconds: z.number(), bpm: z.array(z.number())})

    export const AudioResult = Range.extend({
        units: z.array(z.string()),
        report: z.custom<AudioAnalysis.Report>(value => typeof value === "object" && isDefined(value))
    })

    export const LevelsResult = Range.extend({
        rows: z.array(z.object({
            label: z.string(), report: z.custom<AudioAnalysis.Report>(value => typeof value === "object" && isDefined(value))
        })),
        skipped: z.array(z.string())
    })

    export const SpectrogramResult = Range.extend({
        units: z.array(z.string()), bars: z.array(z.number()),
        image: z.object({
            width: z.number(), height: z.number(), minHz: z.number(), maxHz: z.number(), floorDb: z.number(),
            seconds: z.number(), pixels: z.string(), envelope: z.array(z.number())
        })
    })

    // needs the `mcp` prelude. Sets project, time, fromBar, toBar, start, end, rangeSeconds and bpm (lowest, highest)
    const range = `
const project = await openDAW.getProject()
const time = mcp.timeline(project)
const lastEnd = Math.max(1, ...project.audioUnits.flatMap(unit =>
    unit.tracks.flatMap(track => track.regions.map(region => region.position + region.duration))))
let bars = 1
while (time.barPosition(bars + 1) < lastEnd && bars < 10000) {bars++}
const fromBar = Math.min(bars, args.fromBar ?? 1)
const toBar = Math.max(fromBar, Math.min(bars, args.toBar ?? bars))
const start = time.barPosition(fromBar), end = time.barPosition(toBar + 1)
const rangeSeconds = time.secondsAt(end) - time.secondsAt(start)
const tempi = Array.from({length: 33}, (_, index) => time.bpmAt(start + (end - start) * index / 32))
const bpm = [Math.min(...tempi), Math.max(...tempi)]
`

    // Renders a copy of the project, so soloing the wanted units never reaches the studio
    export const analyseAudio = (args: RenderArguments): string => withArguments({...args, units: [...args.units]}, `${range}
const units = mcp.isolate(project, args)
const audio = await project.mixdown({range: {start, end}, tail: args.tail})
return {units, fromBar, toBar, rangeSeconds, bpm, report: mcp.measure(audio, project, fromBar)}`)

    // each unit rendered alone in a fresh copy, without the tail, until the time budget is spent
    export const analyseLevels = (args: RenderArguments & { budgetSeconds: number }): string =>
        withArguments({...args, units: [...args.units]}, `${range}
const names = args.units.length > 0 ? args.units
    : project.audioUnits.filter(unit => unit.kind === "instrument").map(unit => unit.uuid)
const began = Date.now()
const rows = [], skipped = []
for (const name of names) {
    const copy = await openDAW.getProject()
    const unit = copy.audioUnits.find(entry => entry.uuid === name || entry.label === name)
    if (unit === undefined) {throw new Error("No unit '" + name + "'. Call get_project_summary for the labels and uuids.")}
    if (Date.now() - began > args.budgetSeconds * 1000) {
        skipped.push(unit.label)
        continue
    }
    mcp.isolate(copy, {units: [unit.uuid], master: args.master, sends: args.sends})
    const audio = await copy.mixdown({range: {start, end}, tail: 0})
    rows.push({label: unit.label, report: mcp.measure(audio, copy, fromBar)})
}
return {fromBar, toBar, rangeSeconds, bpm, rows, skipped}`)

    export const spectrogram = (args: RenderArguments & { width: int, height: int }): string =>
        withArguments({...args, units: [...args.units]}, `${range}
const units = mcp.isolate(project, args)
const audio = await project.mixdown({range: {start, end}, tail: args.tail, sampleRate: 32000})
const grid = time.grid(fromBar, audio.numberOfFrames / audio.sampleRate + 1)
return {
    units, fromBar, toBar, rangeSeconds, bpm, bars: grid.bars,
    image: mcp.spectrogram(audio, {width: args.width, height: args.height, minHz: 30, maxHz: 16000, floorDb: -96})
}`)

    export const Plugins = `return await openDAW.listPlugins()`

    export const PluginsResult = z.array(z.object({
        id: z.string(), clapId: z.string(), name: z.string(), vendor: z.string(), kind: z.string(),
        local: z.boolean(), description: z.string()
    }))

    export const formatPlugins = (plugins: z.infer<typeof PluginsResult>, presetCount: Func<string, int>): string =>
        plugins.length === 0
            ? "The studio offers no WebCLAP plugins."
            : ["name | kind | vendor | stored on this device | presets (see list_presets) | description",
                ...plugins.map(({name, clapId, kind, vendor, local, description}) =>
                    `${name} | ${kind} | ${vendor} | ${local ? "yes" : "no, downloads on first use"} | ${presetCount(clapId)} | ${
                        description.replaceAll("\n", " ").slice(0, 120)}`)]
                .join("\n")

    export type ReadNotesArguments = { region: string, from: Optional<int>, to: Optional<int>, limit: int }

    export const ReadNotesResult = z.object({
        unit: z.string(), label: z.string(), position: z.number(), duration: z.number(),
        loopDuration: z.number(), loopOffset: z.number(), total: z.number(), truncated: z.boolean(),
        notes: z.array(z.tuple([z.number(), z.number(), z.number(), z.number()]))
    })

    export type ReadNotesResult = z.infer<typeof ReadNotesResult>

    export const readNotes = ({region, from, to, limit}: ReadNotesArguments): string =>
        withArguments({region, from: from ?? null, to: to ?? null, limit}, `
const project = await openDAW.getProject()
const candidates = project.audioUnits.flatMap(unit =>
    unit.noteTracks.flatMap(track => track.regions.map(region => ({unit, region}))))
const found = candidates.find(({region}) => region.uuid === args.region)
if (found === undefined) {
    throw new Error("No note region with uuid '" + args.region + "'. Call get_project_summary to list the region uuids.")
}
const {unit, region} = found
const from = args.from ?? 0
const to = args.to ?? Number.POSITIVE_INFINITY
const events = region.events
    .filter(event => event.position >= from && event.position < to)
    .sort((first, second) => first.position - second.position || first.pitch - second.pitch)
return {
    unit: unit.label, label: region.label, position: region.position, duration: region.duration,
    loopDuration: region.loopDuration, loopOffset: region.loopOffset,
    total: region.events.length, truncated: events.length > args.limit,
    notes: events.slice(0, args.limit)
        .map(event => [event.position, event.duration, event.pitch, Math.round(event.velocity * 100) / 100])
}`)

    export type ImportPart = { label: string, duration: int, notes: ReadonlyArray<NoteRow> }

    export type NoteRow = [position: int, duration: int, pitch: int, velocity: number]

    export const ImportResult = z.array(z.object({label: z.string(), unit: z.string(), region: z.string(), notes: z.number()}))

    // one instrument per part, each with one region holding the part's notes, all in one undo step
    export const importParts = (parts: ReadonlyArray<ImportPart>, bpm: Optional<number>): string =>
        withArguments({parts: parts.map(({label, duration, notes}) => ({label, duration, notes: notes.map(row => [...row])})), bpm: bpm ?? null}, `
const project = await openDAW.getProject()
if (args.bpm !== null) {project.bpm = args.bpm}
const created = args.parts.map(part => {
    const unit = project.addInstrumentUnit("Vaporisateur", {label: part.label})
    const region = unit.noteTracks[0].addRegion({position: 0, duration: part.duration, loopDuration: part.duration, label: part.label})
    region.addEvents(part.notes.map(([position, duration, pitch, velocity]) => ({position, duration, pitch, velocity})))
    return {label: unit.label, unit: unit.uuid, region: region.uuid, notes: part.notes.length}
})
project.openInStudio()
return created`)

    const NoteNames = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const

    export const noteName = (pitch: int): string => `${NoteNames[pitch % 12]}${Math.floor(pitch / 12) - 2}`

    export const formatNotes = (result: ReadNotesResult): string => {
        const {unit, label, position, duration, loopDuration, loopOffset, total, truncated, notes} = result
        const header = [
            `Region '${label}' on '${unit}'`,
            `region position ${position}, duration ${duration}, loopDuration ${loopDuration}, loopOffset ${loopOffset} (ppqn, 960 per quarter note)`,
            `${notes.length} of ${total} notes${truncated ? " (truncated, narrow the range with from/to)" : ""}`,
            "position duration pitch name velocity (position is relative to the region start)"
        ]
        const rows = notes.map(([notePosition, noteDuration, pitch, velocity]) =>
            `${notePosition} ${noteDuration} ${pitch} ${noteName(pitch)} ${velocity}`)
        return [...header, ...rows].join("\n")
    }
}
