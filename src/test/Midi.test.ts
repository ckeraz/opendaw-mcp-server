import {afterAll, beforeAll, describe, expect, it} from "vitest"
import {mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {Client} from "@modelcontextprotocol/sdk/client/index.js"
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js"
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js"
import {ApiSearch} from "../ApiSearch"
import {MidiAnalysis} from "../MidiAnalysis"
import {MidiReference} from "../MidiReference"
import {PresetLibrary} from "../PresetLibrary"
import {StudioLink} from "../StudioLink"
import {Tools} from "../Tools"
import {FakeStudio} from "./FakeStudio"
import {HelperStore} from "../HelperStore"
import {createSong} from "./MidiSong"

const directory = mkdtempSync(join(tmpdir(), "opendaw-midi-"))
const songPath = join(directory, "song.mid")
writeFileSync(songPath, createSong())
writeFileSync(join(directory, "notes.txt"), "not midi")
writeFileSync(join(directory, "broken.mid"), "not midi either")

const token = "secret-token"
const link = new StudioLink({port: 0, token, origins: [], timeoutMs: 5_000})
const client = new Client({name: "test", version: "0"})

const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string, isError: boolean }> => {
    const result = await client.callTool({name, arguments: args})
    const [content] = result.content as Array<{ type: string, text: string }>
    return {text: content.text, isError: result.isError === true}
}

beforeAll(async () => {
    const server = new McpServer({name: "opendaw", version: "0"})
    Tools.register(server, link, () => ApiSearch.parse(""), () => new PresetLibrary([]), new HelperStore(join(tmpdir(), "opendaw-no-helpers")))
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    const studio = await FakeStudio.connect({port: await link.start(), token})
    await studio.host.fetchProject().catch(() => undefined)
    await call("run_script", {apply: true, script: `openDAW.newProject("Remix").openInStudio()`})
})

afterAll(async () => {
    await client.close()
    await link.stop()
    rmSync(directory, {recursive: true, force: true})
})

describe("MidiReference", () => {
    it("reads tempo, signature and one part per track", () => {
        const loaded = MidiReference.load(songPath)
        expect(loaded).toMatchObject({fileName: "song.mid", bpm: 128, tempoChanges: false, signature: [4, 4], bar: 3840})
        expect(loaded.parts.map(({name, channel, notes}) => [name, channel, notes.length]))
            .toEqual([["Bass", 0, 64], ["Keys", 1, 24], ["Lead", 2, 16], ["Kit", 9, 96]])
    })

    it("refuses other files with a reason", () => {
        expect(() => MidiReference.load(join(directory, "notes.txt"))).toThrow("is not a .mid or .midi file")
        expect(() => MidiReference.load(join(directory, "missing.mid"))).toThrow("No file at")
        expect(() => MidiReference.load(join(directory, "broken.mid"))).toThrow("could not be read as a MIDI file")
    })
})

describe("MidiAnalysis", () => {
    const loaded = MidiReference.load(songPath)
    const result = MidiAnalysis.analyse(loaded.parts, loaded.bar)

    it("guesses the role of each part", () => {
        expect(result.parts.map(({role}) => role)).toEqual(["bass", "pad", "lead", "drums"])
        expect(result.parts[0]).toMatchObject({lowest: 28, highest: 38, firstBar: 1, lastBar: 8, notesPerBar: 8})
        expect(result.parts[1].polyphony).toBeCloseTo(3, 1)
        expect(result.parts[2]).toMatchObject({firstBar: 5, lastBar: 8})
    })

    it("finds the key from the pitched parts", () => {
        expect(result.key?.name).toBe("A minor")
        // the E chords bring a G sharp, which is outside A natural minor
        expect(result.key?.fit).toBeGreaterThan(0.9)
        expect(result.key?.fit).toBeLessThan(1)
    })

    it("names the chord of each bar", () => {
        expect(result.bars).toBe(8)
        expect(result.chords).toEqual(["Am", "Dm", "Am", "E", "Am", "Dm", "Am", "E"])
    })

    it("splits sections where parts enter", () => {
        expect(result.sections).toEqual([{fromBar: 1, toBar: 4, parts: [0, 1, 3]}, {fromBar: 5, toBar: 8, parts: [0, 1, 2, 3]}])
    })

    it("does not let a busy bass line outvote the chords", () => {
        const bar = 3840
        // four bars of C#m, A, E, B as held triads against an acid line that hammers A and C#
        const triads = [[49, 52, 56], [45, 49, 52], [52, 56, 59], [47, 51, 54]]
        const pad = {channel: 2, name: "Pad", notes: triads.flatMap((pitches, index) =>
            pitches.map(pitch => ({position: index * bar, duration: bar, pitch, velocity: 0.7})))}
        const acid = {channel: 0, name: "Acid", notes: Array.from({length: 64}, (_, step) =>
            ({position: step * 240, duration: 200, pitch: step % 4 === 3 ? 37 : 33, velocity: 0.9}))}
        const result = MidiAnalysis.analyse([acid, pad], bar)
        expect(["E major", "C# minor"]).toContain(result.key?.name)
        expect(result.chords).toEqual(["C#m", "A", "E", "B"])
        const alone = MidiAnalysis.analyse([acid], bar)
        expect(alone.chords).toEqual(["A (bass note)", "A (bass note)", "A (bass note)", "A (bass note)"])
    })

    it("copes with a single note and with no notes", () => {
        const single = MidiAnalysis.analyse([{channel: 0, name: undefined, notes: [{position: 0, duration: 960, pitch: 60, velocity: 1}]}], 3840)
        expect(single.key).toBeNull()
        expect(single.chords).toEqual(["C (bass note)"])
        expect(MidiAnalysis.analyse([], 3840)).toMatchObject({bars: 0, parts: [], chords: [], sections: []})
    })
})

describe("MIDI tools", () => {
    it("describes a file", async () => {
        const {text, isError} = await call("analyze_midi_file", {path: songPath})
        expect(isError).toBe(false)
        expect(text).toContain("song.mid: 8 bars of 4/4 (3840 ppqn per bar), 128 BPM")
        expect(text).toContain("Key: A minor")
        expect(text).toContain("0 | Bass | bass | 1 | 64 | E0-D1 | 1.0 | 8.0 | 1-8")
        expect(text).toContain("3 | Kit | drums | 10 | 96 |")
        expect(text).toContain("Chords by bar (from the parts that play chords, otherwise the lowest note): 1 Am | 2 Dm | 3 Am | 4 E | 5 Am | 6 Dm | 7 Am | 8 E")
        expect(text).toContain("1-4: parts 0, 1, 3")
        expect(text).toContain("5-8: parts 0, 1, 2, 3")
    })

    it("reports a bad path as a tool error", async () => {
        const {text, isError} = await call("analyze_midi_file", {path: join(directory, "missing.mid")})
        expect(isError).toBe(true)
        expect(text).toContain("No file at")
    })

    it("imports chosen parts as tracks with their notes", async () => {
        const {text, isError} = await call("import_midi_file", {path: songPath, parts: [0, 2], setTempo: true})
        expect(isError).toBe(false)
        expect(text).toContain("Imported 2 parts of song.mid as one undo step and set the tempo to 128 BPM")
        const rows = text.split("\n").slice(2).map(row => row.split(" | "))
        expect(rows.map(([label, role, notes]) => [label, role, notes])).toEqual([["Ref Bass", "bass", "64"], ["Ref Lead", "lead", "16"]])
        const summary = JSON.parse((await call("get_project_summary")).text)
        expect(summary.bpm).toBe(128)
        expect(summary.audioUnits.filter((unit: any) => unit.kind === "instrument").map((unit: any) => unit.label)).toEqual(["Ref Bass", "Ref Lead"])
        const notes = (await call("read_notes", {region: rows[1][4], limit: 2})).text.split("\n")
        expect(notes.slice(-2).map(row => row.split(" ").filter((_, column) => column !== 1)))
            .toEqual([["15360", "69", "A3", "0.79"], ["16320", "72", "C4", "0.79"]])
    })

    it("imports every part without touching the tempo by default, and warns about drums", async () => {
        const {text} = await call("import_midi_file", {path: songPath, prefix: ""})
        expect(text).toContain("Imported 4 parts")
        expect(text).not.toContain("set the tempo")
        expect(text).toContain("A drums part plays pitched notes on the synth")
        expect(text).toContain("Kit | drums | 96 |")
    })

    it("refuses an unknown part number", async () => {
        const {text, isError} = await call("import_midi_file", {path: songPath, parts: [7]})
        expect(isError).toBe(true)
        expect(text).toContain("No part 7 in 'song.mid'")
    })
})
