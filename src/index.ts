#!/usr/bin/env node
import {readFileSync} from "node:fs"
import {createRequire} from "node:module"
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js"
import {StdioServerTransport} from "@modelcontextprotocol/sdk/server/stdio.js"
import {isDefined, Option} from "@opendaw/lib-std"
import {ApiSearch} from "./ApiSearch"
import {Config} from "./Config"
import {HelperStore} from "./HelperStore"
import {PresetCollector} from "./PresetCollector"
import {PresetLibrary} from "./PresetLibrary"
import {StudioLink} from "./StudioLink"
import {Tools} from "./Tools"

// stdout carries the MCP protocol, everything for the user goes to stderr
const log = (message: string): void => {process.stderr.write(`[opendaw-mcp] ${message}\n`)}

const config = Config.load(process.env)
if (process.argv[2] === "token") {
    process.stdout.write(`${config.token}\n`)
    process.exit(0)
}
if (process.argv[2] === "collect-presets") {
    const directory = process.argv[3]
    if (!isDefined(directory)) {
        process.stderr.write("Usage: opendaw-mcp collect-presets <folder with plugin sources>\n")
        process.exit(1)
    }
    PresetCollector.collect(directory).forEach(({plugin, file, skipped}) => process.stdout.write(isDefined(file)
        ? `${plugin}: ${file.presets.length} presets -> ${PresetLibrary.write(config.presets, file)}\n`
        : `${plugin}: skipped, ${skipped}\n`))
    process.exit(0)
}

let apiSearch: Option<ApiSearch> = Option.None
const resolveApi = (): ApiSearch => {
    if (apiSearch.isEmpty()) {
        const file = process.env.OPENDAW_MCP_API_FILE
            ?? createRequire(import.meta.url).resolve("@opendaw/studio-scripting/api.declaration")
        apiSearch = Option.wrap(ApiSearch.parse(readFileSync(file, "utf-8")))
    }
    return apiSearch.unwrap()
}

const link = new StudioLink(config)
link.start().then(
    port => log(`Waiting for the studio on ws://127.0.0.1:${port}. Token: ${
        isDefined(config.tokenFile) ? `see ${config.tokenFile} or run 'opendaw-mcp token'` : "from OPENDAW_MCP_TOKEN"}`),
    (reason: Error) => log(`Bridge is not available: ${reason.message}`))

const server = new McpServer({name: "opendaw", version: "0.0.1"}, {instructions: Tools.Instructions})
Tools.register(server, link, resolveApi, () => PresetLibrary.load(config.presets), new HelperStore(config.helpers))
// the WebSocket server keeps the process alive, so leave when the MCP client is gone
const shutdown = (): void => {link.stop().finally(() => process.exit(0))}
process.stdin.once("end", shutdown)
process.stdin.once("close", shutdown)
process.once("SIGINT", shutdown)
process.once("SIGTERM", shutdown)
await server.connect(new StdioServerTransport())
