import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {join} from "node:path"
import {isNull} from "@opendaw/lib-std"

export type SavedHelper = { name: string, description: string, source: string }

// Script helpers the assistant saved, one JSON file each, put on the `mcp` global of every run_script
export class HelperStore {
    static readonly Reserved: ReadonlyArray<string> =
        ["timeline", "isolate", "sanitize", "placeSanitized", "place", "pitchOf", "spectrogram", "measureAudio", "measure", "mcp"]

    readonly #directory: string

    constructor(directory: string) {this.#directory = directory}

    list(): ReadonlyArray<SavedHelper> {
        if (!existsSync(this.#directory)) {return []}
        return readdirSync(this.#directory).filter(file => file.endsWith(".json")).sort().flatMap(file => {
            const parsed: unknown = JSON.parse(readFileSync(join(this.#directory, file), "utf-8"))
            return HelperStore.#isHelper(parsed) ? [parsed] : []
        })
    }

    // an empty source deletes the helper
    save({name, description, source}: SavedHelper): string {
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) {throw new Error(`'${name}' is not a JavaScript identifier.`)}
        if (HelperStore.Reserved.includes(name)) {throw new Error(`'${name}' is a built-in helper, choose another name.`)}
        const file = join(this.#directory, `${name}.json`)
        if (source.trim().length === 0) {
            if (!existsSync(file)) {throw new Error(`No helper '${name}' is saved.`)}
            rmSync(file)
            return `Deleted mcp.${name}.`
        }
        new Function(`return (${source})`)
        mkdirSync(this.#directory, {recursive: true})
        writeFileSync(file, JSON.stringify({name, description, source}, null, 2))
        return `Saved mcp.${name}. Every run_script can call it from now on.`
    }

    static #isHelper(value: unknown): value is SavedHelper {
        if (typeof value !== "object" || isNull(value)) {return false}
        const {name, description, source} = value as Record<string, unknown>
        return typeof name === "string" && typeof description === "string" && typeof source === "string"
    }
}
