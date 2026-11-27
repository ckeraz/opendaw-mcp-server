import {int} from "@opendaw/lib-std"

export type ApiEntry = { name: string, text: string }

const NamePattern = /^(?:export |declare )*(?:interface|type|enum|const|class|function|namespace)\s+(\w+)/m
const MaxEntryLength = 6_000
const MaxTotalLength = 16_000

// Searches the flattened scripting declarations (api.declaration.d.ts) by keyword
export class ApiSearch {
    static parse(source: string): ApiSearch {
        const entries = source.split(/\n\n(?=\S)/)
            .map(text => ({name: NamePattern.exec(text)?.[1] ?? "", text: text.trim()}))
            .filter(({name}) => name.length > 0)
        return new ApiSearch(entries)
    }

    readonly #entries: ReadonlyArray<ApiEntry>

    private constructor(entries: ReadonlyArray<ApiEntry>) {this.#entries = entries}

    get names(): ReadonlyArray<string> {return this.#entries.map(({name}) => name)}

    search(query: string, limit: int): ReadonlyArray<ApiEntry> {
        const terms = query.toLowerCase().split(/[^a-z0-9_]+/).filter(term => term.length > 1)
        if (terms.length === 0) {return []}
        const scored = this.#entries
            .map(entry => ({entry, score: terms.reduce((sum, term) => sum + ApiSearch.#score(entry, term), 0)}))
            .filter(({score}) => score > 0)
            .sort((first, second) => second.score - first.score)
            .slice(0, limit)
        let remaining = MaxTotalLength
        const result: Array<ApiEntry> = []
        for (const {entry: {name, text}} of scored) {
            if (remaining <= 0) {break}
            const length = Math.min(text.length, MaxEntryLength, remaining)
            result.push({name, text: length < text.length ? `${text.substring(0, length)}\n// ... truncated` : text})
            remaining -= length
        }
        return result
    }

    static #score({name, text}: ApiEntry, term: string): int {
        const lowerName = name.toLowerCase()
        const occurrences = Math.min(text.toLowerCase().split(term).length - 1, 10)
        if (lowerName === term) {return 100 + occurrences}
        if (lowerName.includes(term)) {return 40 + occurrences}
        return occurrences
    }
}
