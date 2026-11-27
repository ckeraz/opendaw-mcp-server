import {z} from "zod"
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js"
import {CallToolResult} from "@modelcontextprotocol/sdk/types.js"
import {int, isDefined, isNull, JSONValue, Nullable, Optional, Provider} from "@opendaw/lib-std"
import type {EditReport} from "@opendaw/studio-scripting"
import {ApiSearch} from "./ApiSearch"
import {AudioAnalysis} from "./AudioAnalysis"
import {Guide} from "./Guide"
import {Helpers} from "./Helpers"
import {HelperStore} from "./HelperStore"
import {SpectrogramImage} from "./SpectrogramImage"
import {MidiAnalysis} from "./MidiAnalysis"
import {MidiReference} from "./MidiReference"
import {PluginBundle} from "./PluginBundle"
import {PresetLibrary} from "./PresetLibrary"
import {ProjectAnalysis} from "./ProjectAnalysis"
import {Scripts} from "./Scripts"
import {ScriptOutcome, StudioLink} from "./StudioLink"

const text = (value: string): CallToolResult => ({content: [{type: "text", text: value}]})
const failure = (reason: unknown): CallToolResult =>
    ({isError: true, content: [{type: "text", text: reason instanceof Error ? reason.message : String(reason)}]})
const answer = (promise: Promise<string>): Promise<CallToolResult> => promise.then(text, failure)

const RenderTimeoutMs = 10 * 60_000
const ApprovalTimeoutMs = 5 * 60_000
const KeptPreviews = 16

const renderInputs = {
    units: z.array(z.string()).optional().describe("Labels or uuids of units to hear alone: an instrument, or an aux or group "
        + "bus together with the units feeding it. All units as they are mixed when omitted"),
    fromBar: z.number().int().min(1).optional().describe("First bar, counted from 1"),
    toBar: z.number().int().min(1).optional().describe("Last bar, inclusive"),
    master: z.boolean().default(true).describe("false bypasses the master effects, so a solo reading has no limiter gain"),
    sends: z.boolean().default(true).describe("false removes the sends to aux units, so the units play dry")
}

const describeCounts = (record: Record<string, int>): string => Object.entries(record)
    .sort(([, first], [, second]) => second - first).map(([name, amount]) => `${amount} ${name}`).join(", ")

const describeEdit = ({replacesProject, created, removed, changed}: EditReport): Nullable<string> => {
    if (replacesProject) {return "replaces the open project with a new one"}
    const groups: ReadonlyArray<[verb: string, record: Record<string, int>]> =
        [["created", created], ["removed", removed], ["changed", changed]]
    const parts = groups.flatMap(([verb, record]) => Object.keys(record).length === 0 ? [] : [`${verb} ${describeCounts(record)}`])
    return parts.length === 0 ? null : parts.join("; ")
}

// `scriptId` names the script when it was only previewed, so it can be applied without sending it again
const formatResult = ({value, logs, edit}: ScriptOutcome, scriptId: Optional<int>): string => {
    const lines = [`Result: ${JSON.stringify(value)}`, ...(logs.length > 0 ? ["Console:", ...logs] : [])]
    if (isNull(edit)) {return lines.join("\n")}
    const changes = describeEdit(edit)
    if (isNull(changes)) {return [...lines, "Edit: the script changed nothing."].join("\n")}
    return [...lines, edit.applied
        ? `Applied as one undo step: ${changes}.`
        : `Preview only, NOTHING WAS APPLIED. It would have: ${changes}. To apply it, call run_script with `
        + `scriptId ${scriptId} and apply true (no script).`].join("\n")
}

export namespace Tools {
    export const Instructions = [
        "Controls the openDAW studio open in the user's browser.",
        "If a tool says the studio is not connected, ask the user to press Pair in the studio's AI Bridge dialog and",
        "pass the code they tell you to pair_studio.",
        "Call get_project_summary first. Read notes with read_notes. For harmony, sections and drum patterns call",
        "analyze_project before writing music that has to fit. get_studio_context tells what the user has selected.",
        "Change the project with run_script. It previews unless apply is true: the result names what the edit would",
        "do and a scriptId, and run_script with that scriptId and apply true applies it without sending the script again.",
        "Pass apply true right away for small edits you are sure of. Every applied edit reports what it changed.",
        "After a change to the sound, check it with analyze_audio (levels, loudness, clipping, clicks, timing against the grid),",
        "analyze_levels (the balance of every unit in one call) and render_spectrogram (a picture of the sound), and offer",
        "control_playback so the user can listen to the bars in question. Before a bigger build read the guide topics:",
        "they hold measured recipes and pitfalls. Save code you send again and again with save_helper.",
        "Before writing a script, call search_api for every type you use. Do not guess property names.",
        "Positions and durations are in ppqn: 960 per quarter note, 3840 per 4/4 bar. Pitch is the MIDI note number.",
        "A new instrument unit already has one empty note track (unit.noteTracks[0]), add regions to it.",
        "Instruments of type Wclap host a WebCLAP plugin, see list_plugins. Choose its sound with list_presets and",
        "unit.instrument.setParameter(id, index), which works in the script that creates the instrument.",
        "Its other parameters (unit.instrument.parameters, each with name, min, max, value) exist only after the plugin has",
        "loaded in the studio, so read and change them in a later script.",
        "Korpus instruments and Wclap effects were added by the user and cannot be created or edited by a script.",
        "All of them take notes, and can be renamed, mixed, moved and removed.",
        "When the user names an instrument you do not know, call list_plugins before choosing a built-in synth.",
        "To work from a MIDI file, call analyze_midi_file, then import_midi_file for the parts you need.",
        "Every applied run_script that calls project.openInStudio() is one undo step in the studio.",
        "After rebuilding a plugin from source, import_plugin_bundle loads the new build into the studio."
    ].join(" ")

    const SummaryShape = z.looseObject({
        audioUnits: z.array(z.looseObject({
            instrument: z.looseObject({plugin: z.string().nullable().optional(), preset: z.number().optional()}).nullable()
        }))
    })

    // the summary script reports a preset as the parameter's value, the library knows its name
    const namePresets = (value: JSONValue, library: PresetLibrary): unknown => {
        const parsed = SummaryShape.safeParse(value)
        if (!parsed.success) {return value}
        return {
            ...parsed.data, audioUnits: parsed.data.audioUnits.map(unit => {
                const {instrument} = unit
                if (isNull(instrument) || !isDefined(instrument.preset) || !isDefined(instrument.plugin)) {return unit}
                const index = Math.round(instrument.preset)
                const preset = library.find(instrument.plugin)
                    .map(file => file.presets.find(entry => entry.index === index)).unwrapOrUndefined()
                return {
                    ...unit, instrument: {
                        ...instrument, preset: isDefined(preset) ? {index, name: preset.name, category: preset.category} : {index}
                    }
                }
            })
        }
    }

    const describeProject = (notes: ProjectAnalysis.Notes, drumNames: Optional<ReadonlyArray<string>>): string => {
        const {bar, bpm, numerator, denominator, key: keyTrack} = notes
        const sounding = notes.parts.filter(part => part.notes.length > 0)
        if (sounding.length === 0) {return "The project has no notes in regions that play."}
        const drums = sounding.map(part => isDefined(drumNames)
            ? drumNames.includes(part.label) || drumNames.includes(part.uuid) : ProjectAnalysis.isDrums(part))
        const parts = ProjectAnalysis.toParts(sounding, drums)
        const {bars, parts: summaries, key, chords, sections} = MidiAnalysis.analyse(parts, bar)
        const grids = sounding.flatMap((part, index) => drums[index] ? [[
            `${part.label}:`,
            ...ProjectAnalysis.drumGrid(parts[index].notes, bar, bars).map(({fromBar, toBar, pitch, pattern}) =>
                `  bars ${fromBar}-${toBar} | ${pitch} ${pitchName(pitch)} | ${pattern}`)
        ].join("\n")] : [])
        return [
            `${bars} bars of ${numerator}/${denominator} (${bar} ppqn per bar), ${Math.round(bpm * 100) / 100} BPM`,
            isNull(key) ? "Key from the notes: too few pitches to tell"
                : `Key from the notes: ${key.name}${isNull(key.alternative) ? "" : ` (or ${key.alternative}, which fits almost as well)`}${
                    key.fit < 0.95 ? `. Loose fit: ${Math.round((1 - key.fit) * 100)}% of the notes are outside this scale` : ""}`,
            `Key track of the project${keyTrack.enabled ? "" : " (key changes switched off)"}: root ${
                MidiAnalysis.noteName(keyTrack.root)}, scale ${ProjectAnalysis.keyTrackNotes(keyTrack)}`,
            "",
            `Parts (the role is a guess from range, polyphony and density${
                isDefined(drumNames) ? "" : ", drums are guessed from the names, pass `drums` to correct it"}):`,
            "part | unit | role | notes | range | notes at once | notes per bar | bars | starts on a 16th | unit uuid",
            ...summaries.map(summary => {
                const part = sounding[summary.index]
                return [summary.index, `${part.label}${part.muted ? " (muted)" : ""}`, summary.role, summary.notes,
                    `${pitchName(summary.lowest)}-${pitchName(summary.highest)}`, summary.polyphony.toFixed(1),
                    summary.notesPerBar.toFixed(1), `${summary.firstBar}-${summary.lastBar}`,
                    `${ProjectAnalysis.onGrid(parts[summary.index].notes)}%`, part.uuid].join(" | ")
            }),
            "",
            `Chords by bar (from the parts that play chords, otherwise the lowest note): ${describeChords(chords)}`,
            "",
            "Sections (bars where the same parts play):",
            ...sections.map(({fromBar, toBar, parts: playing}) =>
                `${fromBar === toBar ? fromBar : `${fromBar}-${toBar}`}: ${playing.length === 0 ? "silence" : `parts ${playing.join(", ")}`}`),
            ...(grids.length === 0 ? [] : ["",
                "Drum patterns, one character per 16th (x: hit in at least half of the bars, o: in fewer, .: never), "
                + "the six most played pitches:", ...grids])
        ].join("\n")
    }

    const describeTempo = ([lowest, highest]: ReadonlyArray<number>): string => Math.abs(highest - lowest) < 0.01
        ? `${Math.round(lowest * 100) / 100} BPM` : `${Math.round(lowest * 10) / 10}-${Math.round(highest * 10) / 10} BPM (tempo automation)`

    const describeRange = ({fromBar, toBar, bpm, rangeSeconds}: z.infer<typeof Scripts.Range>): string =>
        `bars ${fromBar}-${toBar} at ${describeTempo(bpm)} (${Math.round(rangeSeconds * 10) / 10} s`

    const describeAudio = (result: z.infer<typeof Scripts.AudioResult>, {master, sends}: { master: boolean, sends: boolean }): string => [
        `${result.units.length === 0 ? "The mix as it is" : `Only ${result.units.join(", ")}`}, ${describeRange(result)
        }, the rest of the render is the sound ringing on)${master ? "" : ", master effects bypassed"}${sends ? "" : ", dry (no aux sends)"}.`,
        AudioAnalysis.describe(result.report)
    ].join("\n")

    const describeLevels = (result: z.infer<typeof Scripts.LevelsResult>): string => [
        `Each unit alone, ${describeRange(result)}, no tail). Sorted by loudness.`,
        "unit | LUFS | RMS dBFS | peak dBFS | crest dB | <200 Hz % | 200-2k % | 2-8k % | >8k % | correlation",
        ...result.rows.slice().sort((first, second) => second.report.loudness.integrated - first.report.loudness.integrated)
            .map(({label, report: {silent, loudness, rmsDb, peakDb, crestDb, bands, correlation}}) => silent
                ? `${label} | silent in this range`
                : [label, loudness.integrated, rmsDb, peakDb, crestDb, bands.low, bands.lowMid, bands.highMid, bands.high, correlation].join(" | ")),
        ...(result.skipped.length > 0 ? [`Not rendered, the time ran out: ${result.skipped.join(", ")}. Call again for them.`] : [])
    ].join("\n")

    const ImportedPlugin = z.object({
        id: z.string(), plugins: z.array(z.object({clapId: z.string(), name: z.string(), kind: z.string()})),
        replaced: z.array(z.string())
    })

    const PresetLimit = 60

    const describePresets = (library: PresetLibrary, plugin: string, search: Optional<string>, category: Optional<string>): string =>
        library.find(plugin).match({
            none: () => library.files.length === 0
                ? "No preset lists are installed. The plugin still works with its default sound."
                : `No preset list for '${plugin}'. Preset lists exist for: ${library.files.map(file => file.name).join(", ")}.`,
            some: file => {
                const select = `Select a preset with unit.instrument.setParameter(${file.parameter}, <index>) on the plugin's instrument.`
                const filtered = (search ?? "").trim().length > 0 || (category ?? "").trim().length > 0
                if (!filtered && file.presets.length > PresetLimit) {
                    const categories = PresetLibrary.categories(file).map(([name, count]) => `${name.length > 0 ? name : "(none)"} (${count})`)
                    return [`${file.name}: ${file.presets.length} presets. ${select}`,
                        `Categories: ${categories.join(", ")}`,
                        "Call list_presets again with a category or a search word to see names."].join("\n")
                }
                const matches = PresetLibrary.search(file, search, category)
                if (matches.length === 0) {return `${file.name}: no preset matches. Call list_presets with only the plugin to see the categories.`}
                return [`${file.name}: ${matches.length} of ${file.presets.length} presets${
                    matches.length > PresetLimit ? `, showing the first ${PresetLimit}` : ""}. ${select}`,
                    "index | name | category",
                    ...matches.slice(0, PresetLimit).map(({index, name, category}) => `${index} | ${name} | ${category}`)].join("\n")
            }
        })

    const partLabel = ({name, role, index}: MidiAnalysis.PartSummary): string =>
        isDefined(name) && name.length > 0 ? name : `${role.charAt(0).toUpperCase()}${role.substring(1)} ${index + 1}`

    const pitchName = (pitch: number): string => `${MidiAnalysis.noteName(pitch)}${Math.floor(pitch / 12) - 2}`

    // consecutive bars with the same chord become one entry: "1-2 Am | 3 F"
    const describeChords = (chords: ReadonlyArray<string>): string => {
        const runs: Array<{ from: number, to: number, name: string }> = []
        chords.forEach((name, index) => {
            const previous = runs.at(-1)
            if (isDefined(previous) && previous.name === name) {
                previous.to = index + 1
            } else {
                runs.push({from: index + 1, to: index + 1, name})
            }
        })
        return runs.map(({from, to, name}) => `${from === to ? from : `${from}-${to}`} ${name}`).join(" | ")
    }

    const describeMidi = ({fileName, bpm, tempoChanges, signature: [numerator, denominator]}: MidiReference.Loaded,
                          {bar, bars, parts, key, chords, sections}: MidiAnalysis.Result): string => [
        `${fileName}: ${bars} bars of ${numerator}/${denominator} (${bar} ppqn per bar), ${
            isDefined(bpm) ? `${bpm} BPM${tempoChanges ? " at the start, the tempo changes later" : ""}` : "no tempo in the file"}`,
        isNull(key) ? "Key: too few pitches to tell"
            : `Key: ${key.name}${isNull(key.alternative) ? "" : ` (or ${key.alternative}, which fits almost as well)`}${
                key.fit < 0.95 ? `. Loose fit: ${Math.round((1 - key.fit) * 100)}% of the notes are outside this scale, so treat it as a guess` : ""}`,
        "",
        "Parts (the role is a guess from range, polyphony and density):",
        "part | name | role | channel | notes | range | notes at once | notes per bar | bars",
        ...parts.map(part => [part.index, partLabel(part), part.role, part.channel + 1, part.notes,
            `${pitchName(part.lowest)}-${pitchName(part.highest)}`, part.polyphony.toFixed(1), part.notesPerBar.toFixed(1),
            `${part.firstBar}-${part.lastBar}`].join(" | ")),
        "",
        `Chords by bar (from the parts that play chords, otherwise the lowest note): ${describeChords(chords)}`,
        "",
        "Sections (bars where the same parts play):",
        ...sections.map(({fromBar, toBar, parts: playing}) =>
            `${fromBar === toBar ? fromBar : `${fromBar}-${toBar}`}: ${playing.length === 0 ? "silence" : `parts ${playing.join(", ")}`}`),
        "",
        "Use import_midi_file to put parts into the project as tracks."
    ].join("\n")

    const importMidi = (link: StudioLink, path: string, wanted: Optional<ReadonlyArray<number>>, prefix: string,
                        setTempo: boolean): Promise<string> => Promise.resolve().then(() => {
        const loaded = MidiReference.load(path)
        const {parts: summaries} = MidiAnalysis.analyse(loaded.parts, loaded.bar)
        const chosen = isDefined(wanted) ? summaries.filter(({index}) => wanted.includes(index)) : summaries
        const unknown = (wanted ?? []).filter(index => !summaries.some(summary => summary.index === index))
        if (unknown.length > 0) {throw new Error(`No part ${unknown.join(", ")} in '${loaded.fileName}'. Call analyze_midi_file for the part numbers.`)}
        if (chosen.length === 0) {throw new Error(`'${loaded.fileName}' has no notes.`)}
        const parts = chosen.map(summary => ({
            label: `${prefix.length > 0 ? `${prefix} ` : ""}${partLabel(summary)}`,
            duration: summary.lastBar * loaded.bar,
            notes: loaded.parts[summary.index].notes.map(({position, duration, pitch, velocity}): Scripts.NoteRow =>
                [position, Math.max(1, duration), pitch, Math.round(velocity * 1000) / 1000])
        }))
        const bpm = setTempo ? loaded.bpm : undefined
        return link.run(Scripts.importParts(parts, bpm), `Import ${loaded.fileName}`, {apply: true}).then(({value}) => {
            const created = Scripts.ImportResult.parse(value)
            return [`Imported ${created.length} parts of ${loaded.fileName} as one undo step${
                isDefined(bpm) ? ` and set the tempo to ${bpm} BPM` : ""}. Each is a Vaporisateur with its default sound.`,
                "label | role | notes | unit uuid | region uuid",
                ...created.map(({label, unit, region, notes}, index) => `${label} | ${chosen[index].role} | ${notes} | ${unit} | ${region}`),
                chosen.some(({role}) => role === "drums")
                    ? "A drums part plays pitched notes on the synth. Replace its instrument with a drum instrument." : ""
            ].filter(line => line.length > 0).join("\n")
        })
    })

    export const register = (server: McpServer, link: StudioLink, api: Provider<ApiSearch>,
                             presets: Provider<PresetLibrary>, helpers: HelperStore): void => {
        const previews = new Map<int, { script: string, label: string }>()
        const counter = {previews: 0}
        const keepPreview = (script: string, label: string): int => {
            const id = ++counter.previews
            previews.set(id, {script, label})
            previews.delete(id - KeptPreviews)
            return id
        }
        const builtIns = Helpers.prelude([])
        const withHelpers = (script: string): string => `${builtIns}\n${script}`
        const runScript = async (script: Optional<string>, scriptId: Optional<int>, label: string, apply: boolean,
                                 timeoutSeconds: Optional<int>): Promise<string> => {
            if (isDefined(script) === isDefined(scriptId)) {throw new Error("Pass either script or scriptId.")}
            const kept = isDefined(scriptId) ? previews.get(scriptId) : undefined
            if (isDefined(scriptId) && !isDefined(kept)) {
                throw new Error(`No previewed script ${scriptId} is kept (the last ${KeptPreviews} are). Send the script again.`)
            }
            const source = kept?.script ?? script ?? ""
            const outcome = await link.run(`${Helpers.prelude(helpers.list())}\n${source}`, kept?.label ?? label,
                {apply, ...(isDefined(timeoutSeconds) ? {timeoutMs: timeoutSeconds * 1000} : {})})
            const previewed = !apply && !isNull(outcome.edit) && !isNull(describeEdit(outcome.edit))
            return formatResult(outcome, previewed ? scriptId ?? keepPreview(source, label) : undefined)
        }
        server.registerTool("pair_studio", {
            title: "Pair with the studio",
            description: "Connects the studio without the user copying a token. The user opens 'AI Bridge...' in the openDAW "
                + "menu and presses Pair, the studio shows a 6-digit code, and the user tells it to you. Never guess a code.",
            inputSchema: {code: z.string().describe("The 6-digit code the studio shows, as the user said it")}
        }, ({code}) => answer(Promise.resolve().then(() => link.pair(code))))
        server.registerTool("get_project_summary", {
            title: "Project summary",
            description: "Tempo, time signature, key and every audio unit with its instrument, effects, tracks and regions "
                + "(with uuids) of the project open in the studio. A plugin instrument with a known preset list also names "
                + "its preset. Returns {open: false} when no project is open.",
            inputSchema: {}
        }, () => answer(Promise.resolve().then(() => {
            const library = presets()
            const parameters = Object.fromEntries(library.files.map(({clapId, parameter}) => [clapId, parameter]))
            return link.run(Scripts.summary(parameters), "Project summary").then(({value}) => JSON.stringify(namePresets(value, library)))
        })))
        server.registerTool("get_studio_context", {
            title: "Studio context",
            description: "What the user is looking at: the page, whether it plays, the playhead and the loop area (ppqn), the "
                + "selected regions, audio units and devices, and the audio unit and region open in the editors. "
                + "Use it when the user says 'this track' or 'the selected region'.",
            inputSchema: {}
        }, () => answer(link.command("context", null).then(value => JSON.stringify(value))))
        server.registerTool("control_playback", {
            title: "Control playback",
            description: "Starts or stops playback in the studio so the user can listen, optionally from a position and looping "
                + "a range. Positions are ppqn (bar N starts at (N - 1) * ppqnPerBar). Setting or switching off the loop is "
                + "an undo step. To let the user hear one track alone, set unit.solo with run_script first.",
            inputSchema: {
                action: z.enum(["play", "stop"]),
                position: z.number().min(0).optional().describe("Move the playhead here first (ppqn)"),
                loopFrom: z.number().min(0).optional().describe("Loop start (ppqn), together with loopTo"),
                loopTo: z.number().min(0).optional().describe("Loop end (ppqn)"),
                loop: z.boolean().optional().describe("false switches the loop off")
            }
        }, ({action, position, loopFrom, loopTo, loop}) => answer(link.command("transport", {
            action, ...(isDefined(position) ? {position} : {}),
            ...(isDefined(loopFrom) && isDefined(loopTo) ? {loop: {from: loopFrom, to: loopTo}} : loop === false ? {loop: false} : {})
        }).then(value => `${action === "play" ? "Playing" : "Stopped"}. ${JSON.stringify(value)}`)))
        server.registerTool("analyze_project", {
            title: "Analyze project",
            description: "The music of the open project from its notes: key, each instrument with a guessed role, range, density "
                + "and how much of it starts on the 16th grid, the chords per bar, the sections, and the drum patterns per "
                + "block of bars. Muted regions are left out. Does not change the project.",
            inputSchema: {
                drums: z.array(z.string()).optional()
                    .describe("Labels or uuids of the units that play drums. Guessed from the names when omitted")
            }
        }, ({drums}) => answer(link.run(Scripts.ProjectNotes, "Analyze project")
            .then(({value}) => describeProject(ProjectAnalysis.Notes.parse(value), drums))))
        server.registerTool("analyze_audio", {
            title: "Analyze audio",
            description: "Renders the open project offline and measures the result: peak, RMS, loudness (LUFS), clipping, "
                + "stereo correlation, energy by band, level, loudness and crest per bar, possible clicks with their position, "
                + "and how the onsets sit on the 16th grid. Bars and the grid follow tempo automation and signature changes. "
                + "Renders a copy, so nothing changes in the studio. Give a bar range: a whole song takes long.",
            inputSchema: {
                ...renderInputs,
                tail: z.number().min(0).max(30).default(8).describe("Seconds of the sound ringing on after the range")
            }
        }, ({units, fromBar, toBar, master, sends, tail}) => answer(link.run(withHelpers(Scripts.analyseAudio({
            units: units ?? [], fromBar: fromBar ?? null, toBar: toBar ?? null, master, sends, tail
        })), "Analyze audio", {timeoutMs: RenderTimeoutMs})
            .then(({value}) => describeAudio(Scripts.AudioResult.parse(value), {master, sends}))))
        server.registerTool("analyze_levels", {
            title: "Analyze levels",
            description: "Renders every instrument unit alone (or the given units) over a bar range and lists loudness, RMS, "
                + "peak, crest, energy by band and stereo correlation per unit, loudest first: the balance of a mix in one call. "
                + "Bypasses the master chain and the aux returns unless told otherwise. One render per unit, so keep the range short.",
            inputSchema: {
                units: z.array(z.string()).optional().describe("Labels or uuids of units, every instrument unit when omitted"),
                fromBar: z.number().int().min(1).optional().describe("First bar, counted from 1"),
                toBar: z.number().int().min(1).optional().describe("Last bar, inclusive"),
                master: z.boolean().default(false).describe("Keep the master effects (limiter) in the path"),
                sends: z.boolean().default(false).describe("Keep the aux returns (reverb, delay) of each unit")
            }
        }, ({units, fromBar, toBar, master, sends}) => answer(link.run(withHelpers(Scripts.analyseLevels({
            units: units ?? [], fromBar: fromBar ?? null, toBar: toBar ?? null, master, sends, tail: 0,
            budgetSeconds: (RenderTimeoutMs - 60_000) / 1000
        })), "Analyze levels", {timeoutMs: RenderTimeoutMs}).then(({value}) => describeLevels(Scripts.LevelsResult.parse(value)))))
        server.registerTool("render_spectrogram", {
            title: "Render spectrogram",
            description: "Renders bars of the open project (or units alone) and returns a picture: a log-frequency spectrogram "
                + "with bar lines and numbers, and the level below it. Shows what numbers hide: harsh or muddy bands, masking "
                + "between parts, the shape of sidechain pumping, tails, clicks, gaps. Renders a copy, nothing changes in the studio.",
            inputSchema: {
                ...renderInputs,
                tail: z.number().min(0).max(30).default(2).describe("Seconds of the sound ringing on after the range"),
                width: z.number().int().min(200).max(2000).default(1200).describe("Picture width in pixels, one column per slice of time"),
                height: z.number().int().min(64).max(512).default(256).describe("Rows from 30 Hz to 16 kHz")
            }
        }, ({units, fromBar, toBar, master, sends, tail, width, height}) => link.run(withHelpers(Scripts.spectrogram({
            units: units ?? [], fromBar: fromBar ?? null, toBar: toBar ?? null, master, sends, tail, width, height
        })), "Render spectrogram", {timeoutMs: RenderTimeoutMs}).then(({value}): CallToolResult => {
            const result = Scripts.SpectrogramResult.parse(value)
            const input = {image: result.image, bars: result.bars, fromBar: result.fromBar, rangeSeconds: result.rangeSeconds}
            return {
                content: [
                    {type: "image", data: SpectrogramImage.render(input).toString("base64"), mimeType: "image/png"},
                    {type: "text", text: [`${result.units.length === 0 ? "The mix as it is" : `Only ${result.units.join(", ")}`}, ${
                        describeRange(result)}).`, SpectrogramImage.legend(input)].join("\n")}
                ]
            }
        }, failure))
        server.registerTool("save_helper", {
            title: "Save script helper",
            description: "Saves a JavaScript function (or any expression) as mcp.<name>, available in every later run_script, "
                + "also in later sessions. Use it for code you would otherwise send again in each script. "
                + "An empty source deletes the helper. guide with topic 'helpers' lists the built-in and saved ones.",
            inputSchema: {
                name: z.string().describe("A JavaScript identifier"),
                description: z.string().describe("One line: what it does, its arguments and result"),
                source: z.string().describe("A JavaScript expression, usually an arrow function using only its arguments and the script globals")
            }
        }, ({name, description, source}) => answer(Promise.resolve().then(() => helpers.save({name, description, source}))))
        server.registerTool("guide", {
            title: "Guide",
            description: "Measured behaviour of the studio's instruments, effects and tools, collected while composing through "
                + `this bridge: recipes and pitfalls. Topics: ${Guide.topics().join(", ")}. Read the relevant topics before a bigger build.`,
            inputSchema: {topic: z.string().optional().describe("A topic, all of them when omitted")}
        }, ({topic}) => answer(Promise.resolve().then(() => isDefined(topic)
            ? Guide.describe(topic, helpers.list())
            : Guide.topics().map(name => `## ${name}\n${Guide.describe(name, helpers.list())}`).join("\n\n"))))
        server.registerTool("import_plugin_bundle", {
            title: "Import plugin bundle",
            description: "Loads a WebCLAP bundle (.tar.gz or .wasm) from this computer into the studio, for example a plugin "
                + "that was just rebuilt. The user confirms it in the studio. With replace, every device in the open project "
                + "that hosts the same plugin moves to this build as one undo step and keeps its state.",
            inputSchema: {
                path: z.string().describe("Path of the bundle on this computer"),
                replace: z.boolean().default(true).describe("Move the open project's devices of this plugin to the new build")
            }
        }, ({path, replace}) => answer(Promise.resolve().then(() => {
            const {fileName, base64, bytes} = PluginBundle.load(path)
            return link.command("import-plugin", {fileName, base64, replace}, ApprovalTimeoutMs).then(value => {
                const {plugins, replaced} = ImportedPlugin.parse(value)
                return [`Imported ${fileName} (${Math.ceil(bytes / 1024)} KB): ${
                    plugins.map(({name, kind}) => `${name} (${kind})`).join(", ")}.`,
                    replaced.length > 0 ? `Now used by: ${replaced.join(", ")}.`
                        : replace ? "No device in the open project needed to change (none hosts it, or they already use this build)."
                            : "Devices in the project keep the build they have."].join(" ")
            })
        })))
        server.registerTool("read_notes", {
            title: "Read notes",
            description: "Notes of one note region, one per line: position duration pitch name velocity. "
                + "Positions are in ppqn relative to the region start.",
            inputSchema: {
                region: z.string().describe("uuid of a note region, from get_project_summary"),
                from: z.number().int().min(0).optional().describe("Only notes at or after this position (ppqn)"),
                to: z.number().int().min(0).optional().describe("Only notes before this position (ppqn)"),
                limit: z.number().int().min(1).max(5000).default(1000).describe("Maximum number of notes")
            }
        }, ({region, from, to, limit}) => answer(link.run(Scripts.readNotes({region, from, to, limit}), "Read notes")
            .then(({value}) => Scripts.formatNotes(Scripts.ReadNotesResult.parse(value)))))
        server.registerTool("list_plugins", {
            title: "List plugins",
            description: "WebCLAP plugins the studio offers (instruments, audio effects, note effects), published ones and "
                + "those the user installed. Use a plugin instrument in a script with: "
                + "`const plugin = await openDAW.loadPlugin((await openDAW.listPlugins()).find(({name}) => name === \"<name>\")); "
                + "project.addInstrumentUnit(\"Wclap\", {label: \"<label>\"}, {plugin})`. It plays its default sound.",
            inputSchema: {}
        }, () => answer(link.run(Scripts.Plugins, "List plugins")
            .then(({value}) => {
                const library = presets()
                return Scripts.formatPlugins(Scripts.PluginsResult.parse(value), clapId => library.count(clapId))
            })))
        server.registerTool("list_presets", {
            title: "List presets",
            description: "Factory presets of a WebCLAP plugin, by name and category, with the index that selects each. "
                + "Without category or search a large plugin answers with its categories only.",
            inputSchema: {
                plugin: z.string().describe("Plugin name or CLAP id, from list_plugins"),
                category: z.string().optional().describe("Only presets of this category"),
                search: z.string().optional().describe("Words that must appear in the preset name or category")
            }
        }, ({plugin, category, search}) => answer(Promise.resolve().then(() => describePresets(presets(), plugin, search, category))))
        server.registerTool("analyze_midi_file", {
            title: "Analyze MIDI file",
            description: "Reads a .mid file from this computer and describes it: tempo, time signature, key, each part with a "
                + "guessed role (drums, bass, chords, pad, lead, arp), the chords per bar and the sections. Does not change the project.",
            inputSchema: {path: z.string().describe("Path of the .mid file on this computer")}
        }, ({path}) => answer(Promise.resolve().then(() => {
            const loaded = MidiReference.load(path)
            return describeMidi(loaded, MidiAnalysis.analyse(loaded.parts, loaded.bar))
        })))
        server.registerTool("import_midi_file", {
            title: "Import MIDI file",
            description: "Puts parts of a .mid file into the open project: one new instrument per part with one region of its "
                + "notes, as one undo step. Returns the unit and region uuids, so read_notes and run_script can work on them.",
            inputSchema: {
                path: z.string().describe("Path of the .mid file on this computer"),
                parts: z.array(z.number().int().min(0)).optional().describe("Part numbers from analyze_midi_file, all parts if omitted"),
                prefix: z.string().default("Ref").describe("Put in front of each track name, empty for none"),
                setTempo: z.boolean().default(false).describe("Also set the project tempo to the file's opening tempo")
            }
        }, ({path, parts, prefix, setTempo}) => answer(importMidi(link, path, parts, prefix, setTempo)))
        server.registerTool("search_api", {
            title: "Search scripting API",
            description: "TypeScript declarations with documentation of the openDAW scripting API, found by keyword "
                + "(for example 'NoteRegion', 'addInstrumentUnit', 'Vaporisateur', 'ChordTrack'). "
                + "An empty query lists all declaration names.",
            inputSchema: {
                query: z.string().describe("Keywords or type names"),
                limit: z.number().int().min(1).max(12).default(5).describe("Maximum number of declarations")
            }
        }, ({query, limit}) => answer(Promise.resolve().then(() => {
            const search = api()
            if (query.trim().length === 0) {return search.names.join(", ")}
            const entries = search.search(query, limit)
            return entries.length === 0
                ? `Nothing found for '${query}'. Call search_api with an empty query to list all names.`
                : entries.map(entry => entry.text).join("\n\n")
        })))
        server.registerTool("run_script", {
            title: "Run script",
            description: [
                "Runs JavaScript (not TypeScript) in the studio's script sandbox as the body of an async function.",
                "The global `openDAW` is the API. To edit the open project:",
                "`const project = await openDAW.getProject(); /* edit */; project.openInStudio(); return {...}`.",
                "Nothing changes in the studio until project.openInStudio() is called AND apply is true. Then all edits are",
                "one undo step, and the call fails if the user changed the project while the script ran (run it again).",
                "With apply false (the default) openInStudio only reports what the edit would do, with a scriptId:",
                "call run_script again with that scriptId and apply true to apply it without resending the script.",
                "Without openInStudio the script is read-only. `return` a JSON value to get it back, console.log is returned too.",
                "Other globals: PPQN (PPQN.Quarter is 960, PPQN.Bar is 3840), Chord, midiToHz, dbToGain, gainToDb, AudioData, WavFile,",
                "and `mcp` with helpers (tempo-aware timeline, measure, isolate, place notes, pitchOf, saved helpers: guide topic 'helpers').",
                "Use search_api to look up the API before writing a script."
            ].join(" "),
            inputSchema: {
                script: z.string().optional().describe("JavaScript source"),
                scriptId: z.number().int().optional().describe("Instead of script: the id a preview returned, to run that script again"),
                apply: z.boolean().default(false).describe("true applies the script's edit, false only previews it"),
                label: z.string().default("AI edit").describe("Short description of what the script does"),
                timeoutSeconds: z.number().int().min(1).max(600).optional()
                    .describe("How long the script may run, for scripts that render (default 120)")
            }
        }, ({script, scriptId, apply, label, timeoutSeconds}) => answer(runScript(script, scriptId, label, apply, timeoutSeconds)))
    }
}
