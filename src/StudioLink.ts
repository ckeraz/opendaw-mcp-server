import {createHash, timingSafeEqual} from "node:crypto"
import {AddressInfo} from "node:net"
import {RawData, WebSocket, WebSocketServer} from "ws"
import {z} from "zod"
import {int, isDefined, JSONValue, Nullable, Option, Optional} from "@opendaw/lib-std"
import type {BridgeProtocol, EditReport, ScriptResult} from "@opendaw/studio-scripting"

const Hello = z.object({
    type: z.literal("hello"), token: z.string(), protocolVersion: z.number(), studioVersion: z.string()
})
const Pair = z.object({
    type: z.literal("pair"), code: z.string().regex(/^\d{6}$/), protocolVersion: z.number(), studioVersion: z.string()
})
const Counts = z.record(z.string(), z.number())
const Edit = z.object({applied: z.boolean(), replacesProject: z.boolean(), created: Counts, removed: Counts, changed: Counts})
const Result = z.object({
    type: z.literal("result"), id: z.string(), value: z.json(), logs: z.array(z.string()), edit: Edit.nullable()
})
const Failure = z.object({type: z.literal("error"), id: z.string(), message: z.string()})
const FromStudio = z.discriminatedUnion("type", [Hello, Pair, Result, Failure])

type FromStudio = z.infer<typeof FromStudio>
type Pending = { resolve: (result: ScriptOutcome) => void, reject: (reason: Error) => void, timer: NodeJS.Timeout }
type Pairing = { socket: WebSocket, code: string, studioVersion: string, attempts: int, timer: NodeJS.Timeout }
type Request = Omit<BridgeProtocol.Run, "id"> | Omit<BridgeProtocol.Command, "id">

export type ScriptOutcome = ScriptResult & { edit: Nullable<EditReport> }
export type RunOptions = { apply?: boolean, timeoutMs?: int }

const ProtocolVersion: BridgeProtocol.Version = 2
const HelloTimeoutMs = 5_000
const PairingTimeoutMs = 5 * 60_000
const PairingAttempts = 3
const LocalHosts: ReadonlyArray<string> = ["localhost", "127.0.0.1", "[::1]"]

const digest = (value: string): Buffer => createHash("sha256").update(value).digest()
const parse = (data: RawData): Promise<FromStudio> =>
    Promise.resolve().then(() => FromStudio.parse(JSON.parse(data.toString())))

export type StudioLinkOptions = {
    port: int
    token: string
    origins: ReadonlyArray<string>
    timeoutMs: int
}

export class StudioLink {
    static readonly NotConnected = "The studio is not connected. Ask the user to open openDAW in the browser, choose "
        + "'AI Bridge...' in the openDAW menu and press Pair, then to tell you the 6-digit code for pair_studio."
    static readonly NotPairing = "No studio is waiting to pair. Ask the user to open openDAW in the browser, choose "
        + "'AI Bridge...' in the openDAW menu and press Pair, then to tell you the 6-digit code it shows."

    static isAllowedOrigin(origin: Optional<string>, allowed: ReadonlyArray<string>): boolean {
        if (!isDefined(origin)) {return true}
        if (allowed.includes(origin)) {return true}
        return URL.canParse(origin) && LocalHosts.includes(new URL(origin).hostname)
    }

    readonly #options: StudioLinkOptions
    readonly #pending = new Map<string, Pending>()

    #server: Option<WebSocketServer> = Option.None
    #studio: Option<WebSocket> = Option.None
    #studioVersion: Option<string> = Option.None
    #pairing: Option<Pairing> = Option.None
    #problem: Option<string> = Option.None
    #counter: int = 0

    constructor(options: StudioLinkOptions) {this.#options = options}

    get connected(): boolean {return this.#studio.nonEmpty()}
    get studioVersion(): Option<string> {return this.#studioVersion}

    start(): Promise<int> {
        const {port, origins} = this.#options
        return new Promise<int>((resolve, reject) => {
            const server = new WebSocketServer({
                host: "127.0.0.1", port,
                verifyClient: ({origin}: { origin: Optional<string> }) => StudioLink.isAllowedOrigin(origin, origins)
            })
            server.once("error", (reason: Error) => {
                this.#problem = Option.wrap(`The bridge cannot listen on port ${port}: ${reason.message}`)
                reject(reason)
            })
            server.once("listening", () => {
                this.#server = Option.wrap(server)
                resolve((server.address() as AddressInfo).port)
            })
            server.on("connection", socket => this.#accept(socket))
        })
    }

    // apply false previews: the script runs and its edit is reported, the project stays as it is
    run(script: string, label: string, {apply, timeoutMs}: RunOptions = {}): Promise<ScriptOutcome> {
        return this.#request({type: "run", script, label, apply: apply ?? true}, timeoutMs)
    }

    command(name: BridgeProtocol.CommandName, args: JSONValue, timeoutMs?: int): Promise<JSONValue> {
        return this.#request({type: "command", name, args}, timeoutMs).then(({value}) => value)
    }

    // The user read `code` from the studio's pairing dialog. A match hands the studio the token and connects it
    pair(code: string): string {
        if (this.#problem.nonEmpty()) {throw new Error(this.#problem.unwrap())}
        if (this.#studio.nonEmpty()) {return "The studio is already connected."}
        if (this.#pairing.isEmpty()) {throw new Error(StudioLink.NotPairing)}
        const pairing = this.#pairing.unwrap()
        if (!timingSafeEqual(digest(code.replace(/\D/g, "")), digest(pairing.code))) {
            const left = PairingAttempts - ++pairing.attempts
            if (left > 0) {throw new Error(`That is not the code the studio shows. ${left} more ${left === 1 ? "try" : "tries"}.`)}
            this.#endPairing()
            this.#refuse(pairing.socket, "Too many wrong codes")
            throw new Error("Too many wrong codes. The user has to press Pair again for a new code.")
        }
        this.#endPairing()
        this.#adopt(pairing.socket, pairing.studioVersion, {type: "welcome", token: this.#options.token})
        return "Paired. The studio is connected and remembers the token for next time."
    }

    #request(request: Request, timeoutMs: int = this.#options.timeoutMs): Promise<ScriptOutcome> {
        if (this.#problem.nonEmpty()) {return Promise.reject(new Error(this.#problem.unwrap()))}
        if (this.#studio.isEmpty()) {return Promise.reject(new Error(StudioLink.NotConnected))}
        const socket = this.#studio.unwrap()
        const id = String(++this.#counter)
        return new Promise<ScriptOutcome>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id)
                reject(new Error(`The studio did not answer within ${timeoutMs / 1000} seconds.`))
            }, timeoutMs)
            this.#pending.set(id, {resolve, reject, timer})
            this.#send(socket, {...request, id})
        })
    }

    stop(): Promise<void> {
        this.#endPairing()
        this.#studio.ifSome(socket => socket.terminate())
        return new Promise<void>(resolve => this.#server.match({
            none: () => resolve(),
            some: server => {
                server.clients.forEach(client => client.terminate())
                server.close(() => resolve())
            }
        }))
    }

    #accept(socket: WebSocket): void {
        const deadline = setTimeout(() => this.#refuse(socket, "No hello received"), HelloTimeoutMs)
        socket.once("close", () => clearTimeout(deadline))
        socket.once("message", data => {
            clearTimeout(deadline)
            parse(data).then(message => this.#greet(socket, message), () => this.#refuse(socket, "Expected hello"))
        })
    }

    #greet(socket: WebSocket, message: FromStudio): void {
        if (message.type !== "hello" && message.type !== "pair") {return this.#refuse(socket, "Expected hello")}
        if (message.protocolVersion !== ProtocolVersion) {
            return this.#refuse(socket, `Protocol version ${message.protocolVersion} is not supported, the server speaks ${
                ProtocolVersion}. Reload the studio and restart the MCP server so both run the same build`)
        }
        if (this.#studio.nonEmpty()) {return this.#refuse(socket, "Another studio tab is already connected")}
        if (message.type === "pair") {return this.#holdPairing(socket, message.code, message.studioVersion)}
        if (!timingSafeEqual(digest(message.token), digest(this.#options.token))) {
            return this.#refuse(socket, "Invalid token")
        }
        this.#adopt(socket, message.studioVersion, {type: "welcome"})
    }

    #adopt(socket: WebSocket, studioVersion: string, welcome: BridgeProtocol.Welcome): void {
        this.#studio = Option.wrap(socket)
        this.#studioVersion = Option.wrap(studioVersion)
        socket.on("message", data => parse(data).then(answer => this.#receive(answer), () => {}))
        socket.once("close", () => this.#release(socket))
        this.#send(socket, welcome)
    }

    #holdPairing(socket: WebSocket, code: string, studioVersion: string): void {
        this.#pairing.ifSome(previous => {
            this.#endPairing()
            this.#refuse(previous.socket, "Replaced by a newer pairing request")
        })
        const timer = setTimeout(() => {
            this.#endPairing()
            this.#refuse(socket, "Pairing timed out")
        }, PairingTimeoutMs)
        this.#pairing = Option.wrap({socket, code, studioVersion, attempts: 0, timer})
        socket.once("close", () => {
            if (this.#pairing.mapOr(pairing => pairing.socket === socket, false)) {this.#endPairing()}
        })
    }

    #endPairing(): void {
        this.#pairing.ifSome(({timer}) => clearTimeout(timer))
        this.#pairing = Option.None
    }

    #receive(message: FromStudio): void {
        if (message.type === "hello" || message.type === "pair") {return}
        const pending = this.#pending.get(message.id)
        if (!isDefined(pending)) {return}
        this.#pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.type === "result") {
            pending.resolve({value: message.value, logs: message.logs, edit: message.edit})
        } else {
            pending.reject(new Error(message.message))
        }
    }

    #release(socket: WebSocket): void {
        if (!this.#studio.contains(socket)) {return}
        this.#studio = Option.None
        this.#studioVersion = Option.None
        this.#pending.forEach(({reject, timer}) => {
            clearTimeout(timer)
            reject(new Error("The studio disconnected before it answered."))
        })
        this.#pending.clear()
    }

    #refuse(socket: WebSocket, reason: string): void {
        this.#send(socket, {type: "rejected", reason})
        socket.close()
    }

    #send(socket: WebSocket, message: BridgeProtocol.FromServer): void {socket.send(JSON.stringify(message))}
}
