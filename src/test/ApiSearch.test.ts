import {describe, expect, it} from "vitest"
import {readFileSync} from "node:fs"
import {createRequire} from "node:module"
import {ApiSearch} from "../ApiSearch"

const file = createRequire(import.meta.url).resolve("@opendaw/studio-scripting/api.declaration")
const api = ApiSearch.parse(readFileSync(file, "utf-8"))

describe("ApiSearch", () => {
    it("lists the declarations", () => {
        expect(api.names).toEqual(expect.arrayContaining(["Project", "NoteRegion", "NoteEvent", "Api", "Vaporisateur"]))
    })

    it("ranks an exact name first and keeps its documentation", () => {
        const [first] = api.search("NoteRegion", 5)
        expect(first.name).toBe("NoteRegion")
        expect(first.text).toContain("Region holding notes")
    })

    it("finds a declaration by one of its members", () => {
        expect(api.search("addInstrumentUnit", 3).map(entry => entry.name)).toContain("Project")
    })

    it("respects the limit and the size budget", () => {
        const entries = api.search("effect", 12)
        expect(entries.length).toBeLessThanOrEqual(12)
        expect(entries.reduce((sum, entry) => sum + entry.text.length, 0)).toBeLessThan(17_000)
        expect(api.search("project", 2)).toHaveLength(2)
    })

    it("returns nothing for an empty or unknown query", () => {
        expect(api.search("  ", 5)).toEqual([])
        expect(api.search("zzzqqqxxx", 5)).toEqual([])
    })
})
