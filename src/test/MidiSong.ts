// Builds a small Standard MIDI File for tests: 8 bars of 4/4 at 128 BPM in A minor (Am, Dm, Am, E twice)
const Division = 480
const Bar = Division * 4

type Event = { tick: number, order: number, bytes: ReadonlyArray<number> }

const varLen = (value: number): Array<number> => {
    const bytes = [value & 0x7f]
    for (let rest = value >> 7; rest > 0; rest >>= 7) {bytes.unshift((rest & 0x7f) | 0x80)}
    return bytes
}
const text = (value: string): Array<number> => Array.from(new TextEncoder().encode(value))
const meta = (type: number, data: ReadonlyArray<number>): Array<number> => [0xff, type, data.length, ...data]
const note = (channel: number, pitch: number, start: number, length: number, velocity: number = 100): Array<Event> => [
    {tick: start, order: 1, bytes: [0x90 | channel, pitch, velocity]},
    {tick: start + length, order: 0, bytes: [0x80 | channel, pitch, 0]}
]
const track = (name: string, events: ReadonlyArray<Event>, head: ReadonlyArray<number> = []): Array<number> => {
    const sorted = events.toSorted((first, second) => first.tick - second.tick || first.order - second.order)
    let last = 0
    const body = [0, ...meta(0x03, text(name)), ...head, ...sorted.flatMap(({tick, bytes}) => {
        const delta = varLen(tick - last)
        last = tick
        return [...delta, ...bytes]
    }), 0, 0xff, 0x2f, 0]
    return [0x4d, 0x54, 0x72, 0x6b, (body.length >>> 24) & 0xff, (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff, ...body]
}

const Roots = [33, 38, 33, 28]
const Chords = [[57, 60, 64], [57, 62, 65], [57, 60, 64], [56, 59, 64]]
const Melody = [69, 72, 76, 72, 74, 77, 74, 72, 69, 72, 76, 81, 80, 76, 71, 76]

export const createSong = (): Uint8Array => {
    const bars = Array.from({length: 8}, (_, index) => index)
    const bass = bars.flatMap(bar => Array.from({length: 8}, (_, step) => note(0, Roots[bar % 4], bar * Bar + step * 240, 200)).flat())
    const keys = bars.flatMap(bar => Chords[bar % 4].flatMap(pitch => note(1, pitch, bar * Bar, Bar - 10, 80)))
    const lead = bars.slice(4).flatMap((bar, barIndex) =>
        Array.from({length: 4}, (_, beat) => note(2, Melody[barIndex * 4 + beat], bar * Bar + beat * Division, 400)).flat())
    const drums = bars.flatMap(bar => [
        ...Array.from({length: 4}, (_, beat) => note(9, 36, bar * Bar + beat * Division, 60)).flat(),
        ...Array.from({length: 8}, (_, step) => note(9, 42, bar * Bar + step * 240, 30, 70)).flat()
    ])
    // 468750 microseconds per quarter = 128 BPM, time signature 4/4
    const conductor = track("Song", [], [0, ...meta(0x51, [0x07, 0x27, 0x0e]), 0, ...meta(0x58, [4, 2, 24, 8])])
    const tracks = [conductor, track("Bass", bass), track("Keys", keys), track("Lead", lead), track("Kit", drums)]
    const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, Division >> 8, Division & 0xff]
    return new Uint8Array([...header, ...tracks.flat()])
}
