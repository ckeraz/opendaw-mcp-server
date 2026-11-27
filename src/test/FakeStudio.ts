import {WebSocket} from "ws"
import {AudioData} from "@opendaw/lib-dsp"
import {applyUpdateTasks, BoxGraph, UpdateTask} from "@opendaw/lib-box"
import {BoxIO} from "@opendaw/studio-boxes"
import {ProjectSkeleton} from "@opendaw/studio-adapters"
import {Arrays, JSONValue, Nullable, Option, Optional, panic} from "@opendaw/lib-std"
import {
    BridgeProtocol, EditReport, MixdownOptions, Plugin, Sample, ScriptHostProtocol, ScriptRunner
} from "@opendaw/studio-scripting"

// Stands in for the studio's script host: keeps one project and applies script edits to it
export class FakeHost implements ScriptHostProtocol {
    graph: Nullable<BoxGraph<BoxIO.TypeMap>> = null
    applied: number = 0
    apply: boolean = true
    edit: Nullable<EditReport> = null
    readonly rendered: Array<MixdownOptions> = []

    async hasProject(): Promise<boolean> {return this.graph !== null}
    async showInfo(): Promise<void> {}
    openProject(buffer: ArrayBufferLike): void {
        this.edit = EditReport.replacement(this.apply)
        if (!this.apply) {return}
        const graph = new BoxGraph<BoxIO.TypeMap>(Option.wrap(BoxIO.create))
        graph.fromArrayBuffer(buffer, false)
        this.graph = graph
    }
    applyUpdates(updates: ReadonlyArray<UpdateTask<BoxIO.TypeMap>>, checksum: Int8Array): void {
        const graph = this.graph ?? panic("No project")
        if (!Arrays.equals(graph.checksum(), checksum)) {return panic("Checksum mismatch")}
        this.edit = EditReport.summarise(updates, graph, this.apply)
        if (!this.apply) {return}
        graph.beginTransaction()
        applyUpdateTasks(graph, updates)
        graph.endTransaction()
        this.applied++
    }
    async fetchProject(): Promise<{ buffer: ArrayBuffer, name: string }> {
        const graph = this.graph ?? panic("No project available")
        return {buffer: ProjectSkeleton.encode(graph) as ArrayBuffer, name: "Fake"}
    }
    async addSample(): Promise<Sample> {return panic("not supported")}
    async listSamples(): Promise<ReadonlyArray<Sample>> {return []}
    async removeSamples(): Promise<ReadonlyArray<string>> {return []}
    readonly plugins: Array<Plugin> = []
    async listPlugins(): Promise<ReadonlyArray<Plugin>> {return this.plugins}
    async loadPlugin(id: string): Promise<string> {
        return this.plugins.some(plugin => plugin.id === id) ? `wclap://${id}` : panic(`No plugin with id '${id}'`)
    }
    // two seconds of a 220 Hz sine at half scale with one sample knocked out at one second
    async renderMixdown(_buffer: ArrayBufferLike, options: MixdownOptions): Promise<AudioData> {
        this.rendered.push(options)
        const sampleRate = options.sampleRate ?? 48000
        const audio = AudioData.create(sampleRate, sampleRate * 2, 2)
        audio.frames.forEach(channel => {
            channel.forEach((_, index) => channel[index] = 0.5 * Math.sin(2 * Math.PI * 220 * index / sampleRate))
            channel[sampleRate] = -0.5
        })
        return audio
    }
    async saveFile(): Promise<void> {}
}

export type FakeStudioOptions = { port: number, token: string, origin?: string, protocolVersion?: number, answer?: boolean }

// Speaks the bridge protocol like the studio tab and runs scripts with the real ScriptRunner
export class FakeStudio {
    static connect(options: FakeStudioOptions): Promise<FakeStudio> {
        const {token, protocolVersion} = options
        return FakeStudio.#greet(options, {type: "hello", token, protocolVersion: protocolVersion ?? 2, studioVersion: "test"})
            .then(({studio}) => studio)
    }

    // resolves once the server has accepted the code, with the token it handed over
    static pair(options: Omit<FakeStudioOptions, "token">, code: string): Promise<{ studio: FakeStudio, token: Optional<string> }> {
        return FakeStudio.#greet(options, {type: "pair", code, protocolVersion: options.protocolVersion ?? 2, studioVersion: "test"})
    }

    static #greet({port, origin, answer}: Omit<FakeStudioOptions, "token">, greeting: object)
        : Promise<{ studio: FakeStudio, token: Optional<string> }> {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}`, {origin})
            const studio = new FakeStudio(socket, answer ?? true)
            socket.once("error", reject)
            socket.once("open", () => socket.send(JSON.stringify(greeting)))
            socket.once("message", data => {
                const message: BridgeProtocol.FromServer = JSON.parse(data.toString())
                if (message.type === "welcome") {
                    socket.on("message", next => studio.#receive(JSON.parse(next.toString())))
                    resolve({studio, token: message.token})
                } else if (message.type === "rejected") {
                    reject(new Error(message.reason))
                }
            })
        })
    }

    readonly host = new FakeHost()
    readonly commands: Array<BridgeProtocol.Command> = []
    readonly #runner = new ScriptRunner(this.host)
    readonly #socket: WebSocket
    readonly #answer: boolean

    private constructor(socket: WebSocket, answer: boolean) {
        this.#socket = socket
        this.#answer = answer
    }

    close(): Promise<void> {
        return new Promise<void>(resolve => {
            this.#socket.once("close", () => resolve())
            this.#socket.close()
        })
    }

    #receive(message: BridgeProtocol.FromServer): void {
        if (!this.#answer) {return}
        if (message.type === "command") {
            this.commands.push(message)
            const {id, name, args} = message
            const value: JSONValue = name === "import-plugin"
                ? {id: "build-2", plugins: [{clapId: "com.test.eightfold", name: "Eightfold Palace", kind: "instrument"}], replaced: ["Keys"]}
                : {page: "/", playing: name === "transport", position: 0, project: null, received: args}
            this.#send({type: "result", id, value, logs: [], edit: null})
            return
        }
        if (message.type !== "run") {return}
        const {id, script, apply} = message
        this.host.apply = apply
        this.host.edit = null
        this.#runner.run(script, {sampleRate: 48000, baseFrequency: 440}).then(
            ({value, logs}) => this.#send({type: "result", id, value, logs, edit: this.host.edit}),
            (reason: unknown) => this.#send({type: "error", id, message: reason instanceof Error ? reason.message : String(reason)}))
    }

    #send(message: BridgeProtocol.FromStudio): void {this.#socket.send(JSON.stringify(message))}
}
