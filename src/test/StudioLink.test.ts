import {afterEach, describe, expect, it} from "vitest"
import {tryCatch} from "@opendaw/lib-std"
import {StudioLink} from "../StudioLink"
import {FakeStudio} from "./FakeStudio"

const token = "secret-token"
const links: Array<StudioLink> = []
const startLink = async (timeoutMs: number = 2_000): Promise<{ link: StudioLink, port: number }> => {
    const link = new StudioLink({port: 0, token, origins: ["https://opendaw.studio"], timeoutMs})
    links.push(link)
    return {link, port: await link.start()}
}

// the pairing request reaches the server a moment after the studio sent it, so a test polls this
const attempt = (link: StudioLink, code: string): string => {
    const result = tryCatch(() => link.pair(code))
    return result.status === "success" ? result.value : String(result.error)
}

afterEach(async () => {
    await Promise.all(links.splice(0).map(link => link.stop()))
})

describe("StudioLink", () => {
    it("refuses to run while no studio is connected", async () => {
        const {link} = await startLink()
        await expect(link.run("return 1", "test")).rejects.toThrow("not connected")
    })

    it("rejects a wrong token", async () => {
        const {link, port} = await startLink()
        await expect(FakeStudio.connect({port, token: "wrong"})).rejects.toThrow("Invalid token")
        expect(link.connected).toBe(false)
    })

    it("rejects an unsupported protocol version", async () => {
        const {port} = await startLink()
        await expect(FakeStudio.connect({port, token, protocolVersion: 1})).rejects.toThrow("not supported")
    })

    it("rejects a web page from a foreign origin", async () => {
        const {link, port} = await startLink()
        await expect(FakeStudio.connect({port, token, origin: "https://evil.example"})).rejects.toThrow()
        expect(link.connected).toBe(false)
    })

    it("accepts localhost and listed origins", async () => {
        const allowed = ["https://opendaw.studio"]
        expect(StudioLink.isAllowedOrigin("http://localhost:8080", allowed)).toBe(true)
        expect(StudioLink.isAllowedOrigin("https://127.0.0.1:8080", allowed)).toBe(true)
        expect(StudioLink.isAllowedOrigin("https://opendaw.studio", allowed)).toBe(true)
        expect(StudioLink.isAllowedOrigin("https://opendaw.studio.evil.example", allowed)).toBe(false)
        expect(StudioLink.isAllowedOrigin("http://localhost.evil.example", allowed)).toBe(false)
        expect(StudioLink.isAllowedOrigin(undefined, allowed)).toBe(true)
    })

    it("runs a script in the studio and returns its value and logs", async () => {
        const {link, port} = await startLink()
        await FakeStudio.connect({port, token})
        expect(link.connected).toBe(true)
        const result = await link.run(`console.log("hello"); return {answer: 6 * 7}`, "test")
        expect(result).toEqual({value: {answer: 42}, logs: ["hello"], edit: null})
    })

    it("rejects with the script's error message", async () => {
        const {link, port} = await startLink()
        await FakeStudio.connect({port, token})
        await expect(link.run(`throw new Error("boom")`, "test")).rejects.toThrow("boom")
    })

    it("refuses a second studio tab", async () => {
        const {link, port} = await startLink()
        await FakeStudio.connect({port, token})
        await expect(FakeStudio.connect({port, token})).rejects.toThrow("already connected")
        expect(await link.run("return 1", "test")).toEqual({value: 1, logs: [], edit: null})
    })

    it("accepts a new studio after the first one left", async () => {
        const {link, port} = await startLink()
        const first = await FakeStudio.connect({port, token})
        await first.close()
        await expect.poll(() => link.connected).toBe(false)
        await FakeStudio.connect({port, token})
        expect(await link.run("return 2", "test")).toEqual({value: 2, logs: [], edit: null})
    })

    it("times out when the studio never answers", async () => {
        const {link, port} = await startLink(60)
        await FakeStudio.connect({port, token, answer: false})
        await expect(link.run("return 1", "test")).rejects.toThrow("did not answer")
    })

    it("rejects pending scripts when the studio disconnects", async () => {
        const {link, port} = await startLink()
        const studio = await FakeStudio.connect({port, token, answer: false})
        const pending = expect(link.run("return 1", "test")).rejects.toThrow("disconnected")
        await studio.close()
        await pending
    })

    it("previews an edit without applying it, then applies it", async () => {
        const {link, port} = await startLink()
        const studio = await FakeStudio.connect({port, token})
        await link.run(`openDAW.newProject("Song").openInStudio()`, "create")
        const edit = `const project = await openDAW.getProject(); project.bpm = 77; project.openInStudio()`
        const preview = await link.run(edit, "tempo", {apply: false})
        expect(preview.edit).toMatchObject({applied: false, changed: {"Timeline.bpm": 1}})
        expect(studio.host.applied).toBe(0)
        const applied = await link.run(edit, "tempo")
        expect(applied.edit).toMatchObject({applied: true, changed: {"Timeline.bpm": 1}})
        expect(studio.host.applied).toBe(1)
    })

    it("does not replace the project in a preview", async () => {
        const {link, port} = await startLink()
        const studio = await FakeStudio.connect({port, token})
        const {edit} = await link.run(`openDAW.newProject("Song").openInStudio()`, "create", {apply: false})
        expect(edit).toMatchObject({applied: false, replacesProject: true})
        expect(studio.host.graph).toBeNull()
    })

    it("sends a command and returns the studio's answer", async () => {
        const {link, port} = await startLink()
        const studio = await FakeStudio.connect({port, token})
        expect(await link.command("transport", {action: "play", position: 3840})).toMatchObject({playing: true})
        expect(studio.commands).toEqual([expect.objectContaining({type: "command", name: "transport", args: {action: "play", position: 3840}})])
    })

    it("pairs a studio that shows the right code and hands it the token", async () => {
        const {link, port} = await startLink()
        expect(() => link.pair("123456")).toThrow("No studio is waiting to pair")
        const pairing = FakeStudio.pair({port}, "048213")
        await expect.poll(() => attempt(link, "000000")).toContain("not the code")
        expect(link.connected).toBe(false)
        expect(link.pair("048 213")).toContain("Paired")
        const {token: received} = await pairing
        expect(received).toBe(token)
        expect(link.connected).toBe(true)
        expect(await link.run("return 3", "test")).toEqual({value: 3, logs: [], edit: null})
        expect(link.pair("048213")).toContain("already connected")
    })

    it("drops a pairing request after three wrong codes", async () => {
        const {link, port} = await startLink()
        const pairing = FakeStudio.pair({port}, "111111")
        const rejected = expect(pairing).rejects.toThrow("Too many wrong codes")
        await expect.poll(() => attempt(link, "222222")).toContain("2 more tries")
        expect(() => link.pair("222222")).toThrow("1 more try")
        expect(() => link.pair("222222")).toThrow("Too many wrong codes")
        await rejected
        expect(() => link.pair("111111")).toThrow("No studio is waiting to pair")
    })

    it("refuses a malformed pairing code and a pairing while a studio is connected", async () => {
        const {port} = await startLink()
        await expect(FakeStudio.pair({port}, "12ab")).rejects.toThrow("Expected hello")
        await FakeStudio.connect({port, token})
        await expect(FakeStudio.pair({port}, "123456")).rejects.toThrow("already connected")
    })

    it("reports a port that is already in use", async () => {
        const {port} = await startLink()
        const second = new StudioLink({port, token, origins: [], timeoutMs: 1_000})
        await expect(second.start()).rejects.toThrow()
        await expect(second.run("return 1", "test")).rejects.toThrow(`cannot listen on port ${port}`)
    })
})
