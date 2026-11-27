import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from "node:fs"
import {join} from "node:path"
import {z} from "zod"
import {int, isDefined, Option, Optional, tryCatch} from "@opendaw/lib-std"

// One file per plugin, `<clapId>.json`. `parameter` is the CLAP id of the plugin's preset parameter and a preset's
// `index` the value to set it to.
export const PresetFile = z.object({
    clapId: z.string(),
    name: z.string(),
    parameter: z.number().int(),
    presets: z.array(z.object({index: z.number().int(), name: z.string(), category: z.string()}))
})

export type PresetFile = z.infer<typeof PresetFile>
export type Preset = PresetFile["presets"][number]

export class PresetLibrary {
    static load(directory: string): PresetLibrary {
        if (!existsSync(directory)) {return new PresetLibrary([])}
        const files = readdirSync(directory).filter(name => name.endsWith(".json")).sort().flatMap(name => {
            const parsed = tryCatch(() => PresetFile.parse(JSON.parse(readFileSync(join(directory, name), "utf-8"))))
            return parsed.status === "success" ? [parsed.value] : []
        })
        return new PresetLibrary(files)
    }

    readonly #files: ReadonlyArray<PresetFile>

    constructor(files: ReadonlyArray<PresetFile>) {this.#files = files}

    get files(): ReadonlyArray<PresetFile> {return this.#files}

    // by CLAP id or by name, ignoring case
    find(plugin: string): Option<PresetFile> {
        const wanted = plugin.trim().toLowerCase()
        return Option.wrap(this.#files.find(file => file.clapId.toLowerCase() === wanted)
            ?? this.#files.find(file => file.name.toLowerCase() === wanted))
    }

    count(clapId: string): int {return this.#files.find(file => file.clapId === clapId)?.presets.length ?? 0}

    static search({presets}: PresetFile, search: Optional<string>, category: Optional<string>): ReadonlyArray<Preset> {
        const terms = (search ?? "").toLowerCase().split(/\s+/).filter(term => term.length > 0)
        const wantedCategory = category?.trim().toLowerCase()
        return presets.filter(preset => {
            const text = `${preset.name} ${preset.category}`.toLowerCase()
            return (!isDefined(wantedCategory) || wantedCategory.length === 0 || preset.category.toLowerCase() === wantedCategory)
                && terms.every(term => text.includes(term))
        })
    }

    static categories({presets}: PresetFile): ReadonlyArray<[category: string, count: int]> {
        const counts = new Map<string, int>()
        presets.forEach(({category}) => counts.set(category, (counts.get(category) ?? 0) + 1))
        return Array.from(counts).sort(([first], [second]) => first.localeCompare(second))
    }

    static write(directory: string, file: PresetFile): string {
        mkdirSync(directory, {recursive: true})
        const path = join(directory, `${file.clapId}.json`)
        writeFileSync(path, `${JSON.stringify(file)}\n`)
        return path
    }
}
