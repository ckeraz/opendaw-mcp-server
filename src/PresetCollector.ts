import {existsSync, readdirSync, readFileSync} from "node:fs"
import {join} from "node:path"
import {isDefined, JSONValue, Optional, tryCatch} from "@opendaw/lib-std"
import {PresetFile} from "./PresetLibrary"

// Builds preset files from a folder of plugin sources: each `<plugin>/plugin.cpp` names the CLAP id and the preset
// parameter (`presetId = n`), each `<plugin>/dist/bank.json` lists the presets in the order of that parameter.
export namespace PresetCollector {
    export type Outcome = { plugin: string, file: Optional<PresetFile>, skipped: Optional<string> }

    const ListKeys = ["programs", "kits", "presets"] as const
    const NameKeys = ["name", "display_name", "label"] as const
    const CategoryKeys = ["category", "family", "group"] as const

    type Entry = { [key: string]: Optional<JSONValue> }

    const isEntry = (value: Optional<JSONValue>): value is Entry =>
        typeof value === "object" && isDefined(value) && value !== null && !Array.isArray(value)

    const textOf = (entry: Entry, keys: ReadonlyArray<string>): Optional<string> => {
        const key = keys.find(candidate => typeof entry[candidate] === "string")
        const value = isDefined(key) ? entry[key] : undefined
        return typeof value === "string" ? value : undefined
    }

    const entriesOf = (bank: JSONValue): ReadonlyArray<Entry> => {
        const list = Array.isArray(bank) ? bank
            : isEntry(bank) ? ListKeys.map(key => bank[key]).find(value => Array.isArray(value)) : undefined
        return Array.isArray(list) ? list.filter(isEntry) : []
    }

    const collectOne = (directory: string, plugin: string): Outcome => {
        const sourcePath = join(directory, plugin, "plugin.cpp")
        const bankPath = join(directory, plugin, "dist", "bank.json")
        if (!existsSync(sourcePath)) {return {plugin, file: undefined, skipped: "no plugin.cpp"}}
        if (!existsSync(bankPath)) {return {plugin, file: undefined, skipped: "no dist/bank.json (build the plugin first)"}}
        const source = readFileSync(sourcePath, "utf-8")
        const clapId = /\.id\s*=\s*"([^"]+)"/.exec(source)?.[1]
        const parameter = /\bpresetId\s*=\s*(\d+)/.exec(source)?.[1]
        const name = /\.name\s*=\s*"([^"]+)"/.exec(source)?.[1]
        if (!isDefined(clapId)) {return {plugin, file: undefined, skipped: "no CLAP id in plugin.cpp"}}
        if (!isDefined(parameter)) {return {plugin, file: undefined, skipped: "no preset parameter (presetId) in plugin.cpp"}}
        const bank = tryCatch(() => JSON.parse(readFileSync(bankPath, "utf-8")) as JSONValue)
        if (bank.status === "failure") {return {plugin, file: undefined, skipped: "dist/bank.json is not valid JSON"}}
        const presets = entriesOf(bank.value).flatMap((entry, index) => {
            const presetName = textOf(entry, NameKeys)
            return isDefined(presetName) ? [{index, name: presetName, category: textOf(entry, CategoryKeys) ?? ""}] : []
        })
        if (presets.length === 0) {return {plugin, file: undefined, skipped: "no named presets in dist/bank.json"}}
        return {plugin, file: {clapId, name: name ?? plugin, parameter: Number.parseInt(parameter, 10), presets}, skipped: undefined}
    }

    export const collect = (directory: string): ReadonlyArray<Outcome> =>
        readdirSync(directory, {withFileTypes: true}).filter(entry => entry.isDirectory())
            .map(entry => entry.name).sort().map(plugin => collectOne(directory, plugin))
}
