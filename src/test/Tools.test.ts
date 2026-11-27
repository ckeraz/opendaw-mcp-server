import {afterAll, beforeAll, describe, expect, it} from "vitest"
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {createRequire} from "node:module"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {Client} from "@modelcontextprotocol/sdk/client/index.js"
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js"
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js"
import {ApiSearch} from "../ApiSearch"
import {PresetLibrary} from "../PresetLibrary"
import {StudioLink} from "../StudioLink"
import {Tools} from "../Tools"
import {FakeStudio} from "./FakeStudio"
import {HelperStore} from "../HelperStore"

// MCP client -> server -> WebSocket -> fake studio running the real ScriptRunner
const token = "secret-token"
const link = new StudioLink({port: 0, token, origins: [], timeoutMs: 5_000})
const client = new Client({name: "test", version: "0"})
let studio: FakeStudio
const helpers = new HelperStore(join(mkdtempSync(join(tmpdir(), "opendaw-helpers-")), "helpers"))

const library = new PresetLibrary([{
    clapId: "com.test.eightfold", name: "Eightfold Palace", parameter: 0,
    presets: [{index: 0, name: "Notch Space Pad", category: "Pad"}, {index: 1, name: "Deep Sub", category: "Bass"},
        {index: 2, name: "Glass Pad", category: "Pad"}]
}, {
    clapId: "com.test.big", name: "Big Bank", parameter: 3,
    presets: Array.from({length: 200}, (_, index) => ({index, name: `Tone ${index}`, category: index % 2 === 0 ? "Lead" : "Keys"}))
}])

const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string, isError: boolean }> => {
    const result = await client.callTool({name, arguments: args})
    const [content] = result.content as Array<{ type: string, text: string }>
    return {text: content.text, isError: result.isError === true}
}

beforeAll(async () => {
    const file = createRequire(import.meta.url).resolve("@opendaw/studio-scripting/api.declaration")
    const api = ApiSearch.parse(readFileSync(file, "utf-8"))
    const server = new McpServer({name: "opendaw", version: "0"}, {instructions: Tools.Instructions})
    Tools.register(server, link, () => api, () => library, helpers)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
})

afterAll(async () => {
    await client.close()
    await link.stop()
})

describe("MCP tools", () => {
    it("lists the tools", async () => {
        const {tools} = await client.listTools()
        expect(tools.map(tool => tool.name).sort())
            .toEqual(["analyze_audio", "analyze_levels", "analyze_midi_file", "analyze_project", "control_playback", "get_project_summary",
                "get_studio_context", "guide", "import_midi_file", "import_plugin_bundle", "list_plugins", "list_presets", "pair_studio",
                "read_notes", "render_spectrogram", "run_script", "save_helper", "search_api"])
    })

    it("explains how to connect while the studio is missing", async () => {
        const port = await link.start()
        const {text, isError} = await call("get_project_summary")
        expect(isError).toBe(true)
        expect(text).toContain("AI Bridge")
        expect(text).toContain("pair_studio")
        expect((await call("pair_studio", {code: "123456"})).text).toContain("No studio is waiting to pair")
        const pairing = FakeStudio.pair({port}, "271828")
        await expect.poll(async () => (await call("pair_studio", {code: "271 828"})).text).toContain("Paired")
        const paired = await pairing
        expect(paired.token).toBe(token)
        studio = paired.studio
    })

    it("reports that no project is open", async () => {
        expect(JSON.parse((await call("get_project_summary")).text)).toEqual({open: false})
    })

    it("creates a project with notes through run_script", async () => {
        const {text, isError} = await call("run_script", {
            label: "Create bass line", apply: true, script: `
            const project = openDAW.newProject("Song")
            project.bpm = 128
            const unit = project.addInstrumentUnit("Vaporisateur", {label: "Bass"})
            const region = unit.noteTracks[0].addRegion({position: 0, duration: PPQN.Bar, label: "Riff"})
            region.addEvents([36, 36, 43, 48].map((pitch, index) =>
                ({position: index * PPQN.Quarter, duration: PPQN.Quarter / 2, pitch, velocity: 0.8})))
            project.openInStudio()
            console.log("created")
            return {region: region.uuid}`
        })
        expect(isError).toBe(false)
        expect(text).toContain("Result: {\"region\":")
        expect(text).toContain("Console:\ncreated")
        expect(text).toContain("Applied as one undo step: replaces the open project with a new one.")
    })

    it("summarises the project", async () => {
        const summary = JSON.parse((await call("get_project_summary")).text)
        expect(summary).toMatchObject({open: true, bpm: 128, ppqnPerQuarter: 960, ppqnPerBar: 3840})
        const bass = summary.audioUnits.find((unit: { label: string }) => unit.label === "Bass")
        expect(bass.instrument.type).toBe("Vaporisateur")
        const regions = bass.tracks.flatMap((track: { regions: ReadonlyArray<unknown> }) => track.regions)
        expect(regions).toContainEqual(expect.objectContaining({label: "Riff", notes: 4, duration: 3840}))
    })

    it("reads the notes of a region", async () => {
        const summary = JSON.parse((await call("get_project_summary")).text)
        const region = summary.audioUnits.flatMap((unit: any) => unit.tracks)
            .flatMap((track: any) => track.regions).find((entry: any) => entry.label === "Riff")
        const {text} = await call("read_notes", {region: region.uuid})
        expect(text).toContain("4 of 4 notes")
        expect(text.split("\n").slice(-4)).toEqual([
            "0 480 36 C1 0.8", "960 480 36 C1 0.8", "1920 480 43 G1 0.8", "2880 480 48 C2 0.8"])
        const ranged = await call("read_notes", {region: region.uuid, from: 960, to: 2880})
        expect(ranged.text).toContain("2 of 4 notes")
    })

    it("fails clearly for an unknown region", async () => {
        const {text, isError} = await call("read_notes", {region: "nope"})
        expect(isError).toBe(true)
        expect(text).toContain("No note region with uuid 'nope'")
    })

    it("edits the open project as one applied update", async () => {
        const before = studio.host.applied
        const script = `
            const project = await openDAW.getProject()
            project.bpm = 96
            project.findAudioUnit("Bass").noteTracks[0].regions[0].addEvent({position: 3360, duration: 240, pitch: 50})
            project.openInStudio()`
        const preview = await call("run_script", {script})
        expect(preview.text).toContain("Preview only, NOTHING WAS APPLIED. It would have: created 1 NoteEvent; changed 1 Timeline.bpm.")
        expect(studio.host.applied).toBe(before)
        expect(JSON.parse((await call("get_project_summary")).text).bpm).toBe(128)
        const scriptId = Number(/scriptId (\d+)/.exec(preview.text)?.[1])
        const {text, isError} = await call("run_script", {scriptId, apply: true})
        expect(text).toBe("Result: null\nApplied as one undo step: created 1 NoteEvent; changed 1 Timeline.bpm.")
        expect(isError).toBe(false)
        expect(studio.host.applied).toBe(before + 1)
        expect((await call("run_script", {scriptId: 999, apply: true})).text).toContain("No previewed script 999")
        expect((await call("run_script", {})).text).toBe("Pass either script or scriptId.")
        const summary = JSON.parse((await call("get_project_summary")).text)
        expect(summary.bpm).toBe(96)
        expect(summary.audioUnits[0].tracks.flatMap((track: any) => track.regions)[0].notes).toBe(5)
    })

    it("does not change the project without openInStudio", async () => {
        await call("run_script", {script: `const project = await openDAW.getProject(); project.bpm = 60; return project.bpm`})
        expect(JSON.parse((await call("get_project_summary")).text).bpm).toBe(96)
    })

    it("returns a script error as a tool error", async () => {
        const {text, isError} = await call("run_script", {script: `openDAW.newProject().addInstrumentUnit("Nope")`})
        expect(isError).toBe(true)
        expect(text.length).toBeGreaterThan(0)
    })

    it("lists plugins and puts one on a new instrument", async () => {
        expect((await call("list_plugins")).text).toBe("The studio offers no WebCLAP plugins.")
        studio.host.plugins.push(
            {id: "eightfold", clapId: "com.test.eightfold", name: "Eightfold Palace", vendor: "Test", kind: "instrument", local: true, description: "FM synth"},
            {id: "cloud", clapId: "com.test.cloud", name: "Cloud Keys", vendor: "Test", kind: "instrument", local: false, description: ""})
        const {text} = await call("list_plugins")
        expect(text).toContain("Eightfold Palace | instrument | Test | yes | 3 | FM synth")
        expect(text).toContain("Cloud Keys | instrument | Test | no, downloads on first use | 0 |")
        const created = await call("run_script", {
            apply: true, script: `
            const plugin = await openDAW.loadPlugin((await openDAW.listPlugins()).find(({name}) => name === "Eightfold Palace"))
            const project = await openDAW.getProject()
            const unit = project.addInstrumentUnit("Wclap", {label: "Keys"}, {plugin})
            unit.noteTracks[0].addRegion({duration: PPQN.Bar}).addEvent({pitch: 60, duration: 960})
            project.openInStudio()`
        })
        expect(created.isError).toBe(false)
        const summary = JSON.parse((await call("get_project_summary")).text)
        const keys = summary.audioUnits.find((unit: { label: string }) => unit.label === "Keys")
        expect(keys.instrument).toEqual({type: "Wclap", label: "Keys", plugin: "com.test.eightfold"})
    })

    it("lists presets by name, category and search", async () => {
        const all = (await call("list_presets", {plugin: "eightfold palace"})).text
        expect(all).toContain("3 of 3 presets. Select a preset with unit.instrument.setParameter(0, <index>)")
        expect(all).toContain("1 | Deep Sub | Bass")
        const pads = (await call("list_presets", {plugin: "com.test.eightfold", category: "pad"})).text.split("\n")
        expect(pads.slice(2)).toEqual(["0 | Notch Space Pad | Pad", "2 | Glass Pad | Pad"])
        expect((await call("list_presets", {plugin: "Eightfold Palace", search: "glass"})).text).toContain("1 of 3 presets")
        expect((await call("list_presets", {plugin: "Eightfold Palace", search: "choir"})).text).toContain("no preset matches")
    })

    it("answers with categories for a large bank and caps long lists", async () => {
        const overview = (await call("list_presets", {plugin: "Big Bank"})).text
        expect(overview).toContain("200 presets")
        expect(overview).toContain("Categories: Keys (100), Lead (100)")
        expect(overview).not.toContain("Tone 5")
        const leads = (await call("list_presets", {plugin: "Big Bank", category: "Lead"})).text
        expect(leads).toContain("100 of 200 presets, showing the first 60")
        expect(leads).toContain("setParameter(3, <index>)")
        expect(leads.split("\n")).toHaveLength(62)
    })

    it("names the plugins that have preset lists when one is unknown", async () => {
        expect((await call("list_presets", {plugin: "Tapa"})).text).toBe("No preset list for 'Tapa'. Preset lists exist for: Eightfold Palace, Big Bank.")
    })

    it("selects a preset in the script that creates the instrument", async () => {
        const {text, isError} = await call("run_script", {
            apply: true, script: `
            const plugin = await openDAW.loadPlugin((await openDAW.listPlugins()).find(({name}) => name === "Eightfold Palace"))
            const project = await openDAW.getProject()
            const unit = project.addInstrumentUnit("Wclap", {label: "Glass"}, {plugin})
            unit.instrument.setParameter(0, 2)
            project.openInStudio()
            return unit.instrument.parameters.map(({id, value}) => [id, value])`
        })
        expect(isError).toBe(false)
        expect(text).toContain("Result: [[0,2]]")
    })

    it("names the preset of a plugin instrument in the summary", async () => {
        const summary = JSON.parse((await call("get_project_summary")).text)
        const glass = summary.audioUnits.find((unit: { label: string }) => unit.label === "Glass")
        expect(glass.instrument.preset).toEqual({index: 2, name: "Glass Pad", category: "Pad"})
        const keys = summary.audioUnits.find((unit: { label: string }) => unit.label === "Keys")
        expect(keys.instrument.preset).toBeUndefined()
    })

    it("analyses the music of the open project", async () => {
        await call("run_script", {
            apply: true, script: `
            const project = await openDAW.getProject()
            const drums = project.addInstrumentUnit("Vaporisateur", {label: "Drum Kit"})
            const beat = drums.noteTracks[0].addRegion({position: 0, duration: PPQN.Bar * 4, loopDuration: PPQN.Bar})
            beat.addEvents([0, 8].map(step => ({position: step * 240, duration: 120, pitch: 36})))
            beat.addEvents([4, 12].map(step => ({position: step * 240, duration: 120, pitch: 38})))
            const pad = project.addInstrumentUnit("Vaporisateur", {label: "Pad"})
            const chords = pad.noteTracks[0].addRegion({position: 0, duration: PPQN.Bar * 4})
            ;[[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]].forEach((chord, bar) =>
                chords.addEvents(chord.map(pitch => ({position: bar * PPQN.Bar + 7, duration: PPQN.Bar - 7, pitch}))))
            const hidden = pad.noteTracks[0].addRegion({position: PPQN.Bar * 4, duration: PPQN.Bar})
            hidden.addEvent({position: 0, duration: 960, pitch: 61})
            hidden.mute = true
            project.openInStudio()`
        })
        const {text, isError} = await call("analyze_project")
        expect(isError).toBe(false)
        expect(text).toContain("4 bars of 4/4 (3840 ppqn per bar), 96 BPM")
        expect(text).toContain("Chords by bar (from the parts that play chords, otherwise the lowest note): 1 Am | 2 F | 3 C | 4 G")
        expect(text).toMatch(/Drum Kit \| drums \| 16 \|/)
        expect(text).toMatch(/Pad \| pad \| 12 \| .* \| 100% \|/)
        expect(text).toContain("Drum Kit:\n  bars 1-4 | 36 C1 | x.......x.......\n  bars 1-4 | 38 D1 | ....x.......x...")
        expect(text).not.toContain("C#")
        const corrected = (await call("analyze_project", {drums: []})).text
        expect(corrected).not.toContain("Drum patterns")
    })

    it("renders and measures the audio of chosen units and bars", async () => {
        const {text, isError} = await call("analyze_audio", {units: ["Pad"], fromBar: 2, toBar: 3})
        expect(isError).toBe(false)
        expect(studio.host.rendered.at(-1)).toEqual({sampleRate: 48000, range: {start: 3840, end: 11520}, tail: 8})
        expect(text).toContain("Only Pad, bars 2-3 at 96 BPM (5 s")
        expect(text).toContain("2 s rendered. Peak -6 dBFS, RMS -9 dBFS")
        expect(text).toContain("No clipping")
        expect(text).toMatch(/Possible clicks[^\n]*\n {2}bar 2 step 7 \(1 s\)/)
        expect(JSON.parse((await call("get_project_summary")).text).audioUnits
            .find((unit: { label: string }) => unit.label === "Bass").mute).toBe(false)
        const whole = await call("analyze_audio")
        expect(studio.host.rendered.at(-1)).toEqual({sampleRate: 48000, range: {start: 0, end: 19200}, tail: 8})
        expect(whole.text).toContain("The mix as it is, bars 1-5")
        const unknown = await call("analyze_audio", {units: ["Nope"]})
        expect(unknown.isError).toBe(true)
        expect(unknown.text).toContain("No unit 'Nope'")
    })

    it("lists the level of every unit alone", async () => {
        const {text, isError} = await call("analyze_levels", {fromBar: 1, toBar: 2})
        expect(isError).toBe(false)
        expect(text).toContain("Each unit alone, bars 1-2 at 96 BPM")
        expect(text.split("\n").filter(line => /^(Bass|Drum Kit|Pad) \| -/.test(line))).toHaveLength(3)
        expect(studio.host.rendered.at(-1)).toEqual({sampleRate: 48000, range: {start: 0, end: 7680}, tail: 0})
    })

    it("returns a spectrogram picture", async () => {
        const result = await client.callTool({name: "render_spectrogram", arguments: {fromBar: 1, toBar: 1, width: 300, height: 64}})
        const [image, legend] = result.content as Array<{ type: string, data?: string, text?: string }>
        expect(result.isError).not.toBe(true)
        expect(image.type).toBe("image")
        expect(Buffer.from(image.data ?? "", "base64").subarray(1, 4).toString()).toBe("PNG")
        expect(legend.text).toContain("Spectrogram of 2 s")
        expect(studio.host.rendered.at(-1)).toEqual({sampleRate: 32000, range: {start: 0, end: 3840}, tail: 2})
    })

    it("isolates a bus with the units feeding it and strips the sends of units left out", async () => {
        const setup = `const project = await openDAW.getProject()
const aux = project.addAuxUnit({label: "Verb"})
const bass = project.findAudioUnit("Bass"), pad = project.findAudioUnit("Pad"), drums = project.findAudioUnit("Drum Kit")
bass.addSend(aux, {mode: "pre"})
pad.addSend(aux)`
        expect((await call("run_script", {script: `${setup}
const sounding = mcp.isolate(project, {units: ["Verb"]})
return [sounding, bass.mute, pad.mute, drums.mute]`})).text).toContain('Result: [["Bass","Pad","Verb"],false,false,true]')
        expect((await call("run_script", {script: `${setup}
const sounding = mcp.isolate(project, {units: ["Bass"], sends: false})
return [sounding, pad.mute, pad.sends.length, bass.sends.length]`})).text).toContain('Result: [["Bass"],true,0,0]')
    })

    it("saves a helper for later scripts and explains it in the guide", async () => {
        expect((await call("save_helper", {name: "triple", description: "x * 3", source: "value => value * 3"})).text)
            .toContain("Saved mcp.triple")
        expect((await call("run_script", {script: "return [mcp.triple(2), mcp.timeline(await openDAW.getProject()).secondsAt(3840)]"})).text)
            .toContain("Result: [6,2.5]")
        expect((await call("save_helper", {name: "measure", description: "", source: "1"})).isError).toBe(true)
        expect((await call("save_helper", {name: "broken", description: "", source: "value =>"})).isError).toBe(true)
        expect((await call("guide", {topic: "helpers"})).text).toContain("mcp.triple: x * 3")
        expect((await call("guide", {topic: "drums"})).text).toContain("Break slicing")
        expect((await call("save_helper", {name: "triple", description: "", source: ""})).text).toContain("Deleted mcp.triple")
    })

    it("reads the studio context and controls playback", async () => {
        expect(JSON.parse((await call("get_studio_context")).text)).toMatchObject({page: "/", playing: false})
        const {text} = await call("control_playback", {action: "play", position: 3840, loopFrom: 3840, loopTo: 7680})
        expect(text).toContain("Playing.")
        expect(studio.commands.at(-1)?.args).toEqual({action: "play", position: 3840, loop: {from: 3840, to: 7680}})
        await call("control_playback", {action: "stop", loop: false})
        expect(studio.commands.at(-1)?.args).toEqual({action: "stop", loop: false})
    })

    it("sends a plugin bundle from disk to the studio", async () => {
        const directory = mkdtempSync(join(tmpdir(), "opendaw-mcp-"))
        const path = join(directory, "Synth.wclap.tar.gz")
        writeFileSync(path, Buffer.from([31, 139, 8, 0, 1, 2, 3]))
        const {text, isError} = await call("import_plugin_bundle", {path})
        expect(isError).toBe(false)
        expect(text).toContain("Imported Synth.wclap.tar.gz (1 KB): Eightfold Palace (instrument). Now used by: Keys.")
        expect(studio.commands.at(-1)).toMatchObject({
            name: "import-plugin", args: {fileName: "Synth.wclap.tar.gz", base64: "H4sIAAECAw==", replace: true}
        })
        const missing = await call("import_plugin_bundle", {path: join(directory, "none.tar.gz")})
        expect(missing.isError).toBe(true)
        expect((await call("import_plugin_bundle", {path: join(directory, "notes.txt")})).text).toContain("is not a WebCLAP bundle")
        rmSync(directory, {recursive: true})
    })

    it("searches the scripting api", async () => {
        expect((await call("search_api", {query: "NoteRegion"})).text).toContain("interface NoteRegion")
        expect((await call("search_api", {query: ""})).text).toContain("Project")
        expect((await call("search_api", {query: "zzzqqq"})).text).toContain("Nothing found")
    })
})
