import {AudioAnalysis} from "./AudioAnalysis"

// Functions whose source runs in the studio's script worker as the `mcp` global of every script. Each must use
// nothing declared outside itself but the worker's globals (PPQN).
export namespace Helpers {
    type TempoEvent = { position: number, bpm: number, interpolation: { type: string, slope?: number } }
    type SignatureEvent = { position: number, numerator: number, denominator: number }
    type ProjectLike = {
        bpm: number
        timeSignature: { numerator: number, denominator: number }
        tempoTrack: { enabled: boolean, events: ReadonlyArray<TempoEvent> }
        signatureTrack: { enabled: boolean, events: ReadonlyArray<SignatureEvent> }
    }
    export type Grid = { bars: Array<number>, steps: Array<number>, firstBar: number }
    export type Timeline = {
        bpmAt: (position: number) => number
        secondsAt: (position: number) => number
        barPosition: (bar: number) => number
        grid: (fromBar: number, seconds: number) => Grid
    }

    // positions to seconds with the tempo automation, bars with the signature changes. Bars count from 1
    export const timeline = (project: ProjectLike): Timeline => {
        const quarter = 960
        const events = project.tempoTrack.enabled
            ? project.tempoTrack.events.map(({position, bpm, interpolation}) => ({position, bpm, interpolation}))
                .sort((first, second) => first.position - second.position)
            : []
        const curve = (x: number, slope: number): number => {
            if (slope > 0.499999 && slope < 0.500001) {return x}
            const p = Math.min(Math.max(slope, 1e-15), 1 - 1e-15)
            return (p * p) / (1 - p * 2) * (Math.pow((1 - p) / p, 2 * x) - 1)
        }
        const bpmAt = (position: number): number => {
            if (events.length === 0) {return project.bpm}
            if (position <= events[0].position) {return events[0].bpm}
            for (let index = 0; index < events.length; index++) {
                const event = events[index], next = events[index + 1]
                if (next === undefined || position < next.position) {
                    if (next === undefined || event.interpolation.type === "none") {return event.bpm}
                    const x = (position - event.position) / (next.position - event.position)
                    const shaped = event.interpolation.type === "curve" ? curve(x, event.interpolation.slope ?? 0.5) : x
                    return event.bpm + (next.bpm - event.bpm) * shaped
                }
            }
            return events[events.length - 1].bpm
        }
        const span = (from: number, to: number): number => {
            if (to <= from) {return 0}
            const startBpm = bpmAt(from), endBpm = bpmAt(to - 1e-6)
            if (Math.abs(endBpm - startBpm) < 1e-9) {return 60 * (to - from) / quarter / startBpm}
            const slices = 64, width = (to - from) / slices
            let seconds = 0
            for (let slice = 0; slice < slices; slice++) {
                const start = bpmAt(from + slice * width), middle = bpmAt(from + (slice + 0.5) * width)
                const end = bpmAt(from + (slice + 1) * width - 1e-6)
                seconds += 60 * width / quarter * (1 / start + 4 / middle + 1 / end) / 6
            }
            return seconds
        }
        const secondsAt = (position: number): number => {
            const cuts = [0, ...events.map(event => event.position).filter(at => at > 0 && at < position), position]
            let seconds = 0
            for (let index = 1; index < cuts.length; index++) {seconds += span(cuts[index - 1], cuts[index])}
            return seconds
        }
        const signatures = project.signatureTrack.enabled
            ? project.signatureTrack.events.map(({position, numerator, denominator}) => ({position, numerator, denominator}))
                .sort((first, second) => first.position - second.position)
            : []
        const barLength = (numerator: number, denominator: number): number => numerator * quarter * 4 / denominator
        const barPosition = (bar: number): number => {
            let position = 0, length = barLength(project.timeSignature.numerator, project.timeSignature.denominator)
            for (let index = 1; index < bar; index++) {
                position += length
                const change = signatures.find(event => Math.abs(event.position - position) < 1)
                if (change !== undefined) {length = barLength(change.numerator, change.denominator)}
            }
            return position
        }
        // bar and 16th start times in seconds from the start of `fromBar`, covering `seconds`
        const grid = (fromBar: number, seconds: number): Grid => {
            const origin = barPosition(fromBar), originSeconds = secondsAt(origin)
            const bars: Array<number> = [], steps: Array<number> = []
            let bar = fromBar, position = origin, time = 0
            while (time <= seconds && bars.length < 4000) {
                const next = barPosition(bar + 1)
                bars.push(time)
                for (let step = position; step < next; step += 240) {steps.push(secondsAt(step) - originSeconds)}
                position = next
                time = secondsAt(next) - originSeconds
                bar++
            }
            bars.push(time)
            steps.push(time)
            return {bars, steps, firstBar: fromBar}
        }
        return {bpmAt, secondsAt, barPosition, grid}
    }

    type UnitLike = {
        uuid: string, label: string, kind: string, mute: boolean, solo: boolean
        output?: { uuid: string } | null
        sends?: ReadonlyArray<{ target: { uuid: string, kind: string }, remove: () => void }>
    }
    type IsolateProject = {
        audioUnits: ReadonlyArray<UnitLike>
        output: { audioEffects: ReadonlyArray<{ enabled: boolean }> }
    }
    export type IsolateOptions = { units?: ReadonlyArray<string>, master?: boolean, sends?: boolean }

    // Edits a script's copy so only the chosen units sound: a chosen bus keeps the units that feed it, a unit left
    // out is muted and loses its sends (a pre-fader send ignores mute). Answers the labels that still sound
    export const isolate = (project: IsolateProject, {units = [], master = true, sends = true}: IsolateOptions): Array<string> => {
        const all = project.audioUnits.filter(unit => unit.kind !== "output")
        const chosen = all.filter(unit => units.includes(unit.uuid) || units.includes(unit.label))
        const missing = units.filter(name => !chosen.some(unit => unit.uuid === name || unit.label === name))
        if (missing.length > 0) {
            throw new Error(`No unit '${missing.join("', '")}'. Call get_project_summary for the labels and uuids.`)
        }
        if (!master) {project.output.audioEffects.forEach(effect => effect.enabled = false)}
        const feeds = (unit: UnitLike, bus: UnitLike): boolean => unit.output?.uuid === bus.uuid
            || (unit.sends ?? []).some(send => send.target.uuid === bus.uuid)
        const buses = chosen.filter(unit => unit.kind !== "instrument")
        const sounding = chosen.length === 0 ? all
            : all.filter(unit => chosen.includes(unit) || buses.some(bus => feeds(unit, bus)) || unit.kind !== "instrument")
        all.forEach(unit => {
            unit.solo = false
            if (!sounding.includes(unit)) {
                unit.mute = true
                ;(unit.sends ?? []).forEach(send => send.remove())
            } else if (!sends) {
                (unit.sends ?? []).filter(send => send.target.kind === "auxiliary").forEach(send => send.remove())
            }
        })
        return chosen.length === 0 ? [] : sounding.filter(unit => unit.kind === "instrument" || chosen.includes(unit))
            .map(unit => unit.label)
    }

    type NoteLike = { position: number, duration: number, pitch: number }

    // drops a note that restarts its pitch within 40 ppqn and ends a held note 20 ppqn before its pitch restarts
    export const sanitize = <E extends NoteLike>(events: ReadonlyArray<E>): Array<E> => {
        const sorted = events.map(event => ({...event})).sort((first, second) =>
            first.pitch - second.pitch || first.position - second.position)
        const kept: Array<E> = []
        sorted.forEach(event => {
            const previous = kept[kept.length - 1]
            if (previous !== undefined && previous.pitch === event.pitch) {
                if (event.position - previous.position < 40) {return}
                previous.duration = Math.max(1, Math.min(previous.duration, event.position - previous.position - 20))
            }
            kept.push(event)
        })
        return kept.sort((first, second) => first.position - second.position || first.pitch - second.pitch)
    }

    type TrackLike = {
        addRegion: (props: Record<string, unknown>) => { addEvents: (events: ReadonlyArray<object>) => unknown }
    }
    export type PlaceOptions = { bars?: number, bar?: number, label?: string, hue?: number }

    // puts sanitized notes into regions of `bars` bars each, note positions relative to the region
    export const placeSanitized = (track: TrackLike, events: ReadonlyArray<NoteLike>,
                                   {bars = 4, bar = 3840, label, hue}: PlaceOptions = {}): number => {
        const length = bars * bar
        const groups = new Map<number, Array<NoteLike>>()
        events.forEach(event => {
            const index = Math.floor(event.position / length)
            const list = groups.get(index) ?? []
            list.push({...event, position: event.position - index * length,
                duration: Math.min(event.duration, length - (event.position - index * length))})
            groups.set(index, list)
        })
        groups.forEach((list, index) => track.addRegion({
            position: index * length, duration: length, loopDuration: length,
            ...(label === undefined ? {} : {label}), ...(hue === undefined ? {} : {hue})
        }).addEvents(list))
        return groups.size
    }

    type AudioLike = { frames: ReadonlyArray<ArrayLike<number>>, sampleRate: number, numberOfFrames: number }
    export type Pitch = { hz: number, midi: number, note: string, cents: number, clarity: number }

    // fundamental of a steady tone (YIN), from `seconds` of audio starting at `from` seconds
    export const pitchOf = (audio: AudioLike, {from = 0, seconds = 0.5, minHz = 30, maxHz = 2000} = {}): Pitch => {
        const rate = audio.sampleRate
        const start = Math.floor(from * rate), length = Math.min(Math.floor(seconds * rate), audio.numberOfFrames - start)
        const maxLag = Math.floor(rate / minHz), minLag = Math.max(2, Math.floor(rate / maxHz))
        const window = length - maxLag
        if (window < 64) {throw new Error("pitchOf: too little audio for the lowest frequency")}
        const mono = new Float32Array(length)
        for (let index = 0; index < length; index++) {
            let sum = 0
            audio.frames.forEach(channel => sum += channel[start + index])
            mono[index] = sum / audio.frames.length
        }
        const difference = new Float32Array(maxLag + 1)
        for (let lag = 1; lag <= maxLag; lag++) {
            let sum = 0
            for (let index = 0; index < window; index++) {
                const delta = mono[index] - mono[index + lag]
                sum += delta * delta
            }
            difference[lag] = sum
        }
        const normalised = new Float32Array(maxLag + 1).fill(1)
        let running = 0
        for (let lag = 1; lag <= maxLag; lag++) {
            running += difference[lag]
            normalised[lag] = running === 0 ? 1 : difference[lag] * lag / running
        }
        let best = -1
        for (let lag = minLag; lag < maxLag; lag++) {
            if (normalised[lag] < 0.15 && normalised[lag] <= normalised[lag + 1]) {
                best = lag
                break
            }
        }
        if (best === -1) {
            best = minLag
            for (let lag = minLag; lag <= maxLag; lag++) {if (normalised[lag] < normalised[best]) {best = lag}}
        }
        const left = normalised[best - 1], middle = normalised[best], right = normalised[Math.min(maxLag, best + 1)]
        const bend = left - 2 * middle + right
        const lag = best + (Math.abs(bend) < 1e-12 ? 0 : 0.5 * (left - right) / bend)
        const hz = rate / lag, exact = 69 + 12 * Math.log2(hz / 440), midi = Math.round(exact)
        const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
        return {
            hz: Math.round(hz * 100) / 100, midi, note: `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`,
            cents: Math.round((exact - midi) * 1000) / 10, clarity: Math.round((1 - middle) * 100) / 100
        }
    }

    export type SpectrogramOptions = { width: number, height: number, minHz: number, maxHz: number, floorDb: number }
    export type SpectrogramData = { width: number, height: number, minHz: number, maxHz: number, floorDb: number,
        seconds: number, pixels: string, envelope: Array<number> }

    // log-frequency spectrogram of the mono sum, one byte per cell (0 is floorDb, 255 is 0 dBFS), rows from the top
    export const spectrogram = (audio: AudioLike, {width, height, minHz, maxHz, floorDb}: SpectrogramOptions): SpectrogramData => {
        const rate = audio.sampleRate, frames = audio.numberOfFrames
        const size = rate > 64000 ? 8192 : 4096, bits = Math.log2(size)
        const mono = new Float32Array(frames)
        audio.frames.forEach(channel => {for (let index = 0; index < frames; index++) {mono[index] += channel[index] / audio.frames.length}})
        const hann = new Float32Array(size)
        let windowSum = 0
        for (let index = 0; index < size; index++) {
            hann[index] = 0.5 - 0.5 * Math.cos(2 * Math.PI * index / size)
            windowSum += hann[index]
        }
        const reversed = new Uint32Array(size)
        for (let index = 0; index < size; index++) {
            let value = 0
            for (let bit = 0; bit < bits; bit++) {value |= ((index >> bit) & 1) << (bits - 1 - bit)}
            reversed[index] = value
        }
        const real = new Float64Array(size), imaginary = new Float64Array(size)
        const transform = (): void => {
            for (let half = 1; half < size; half <<= 1) {
                const angle = -Math.PI / half
                for (let start = 0; start < size; start += half << 1) {
                    for (let offset = 0; offset < half; offset++) {
                        const cos = Math.cos(angle * offset), sin = Math.sin(angle * offset)
                        const even = start + offset, odd = even + half
                        const oddReal = real[odd] * cos - imaginary[odd] * sin
                        const oddImaginary = real[odd] * sin + imaginary[odd] * cos
                        real[odd] = real[even] - oddReal
                        imaginary[odd] = imaginary[even] - oddImaginary
                        real[even] += oddReal
                        imaginary[even] += oddImaginary
                    }
                }
            }
        }
        const top = Math.min(maxHz, rate / 2)
        const edges = Array.from({length: height + 1}, (_, row) => minHz * Math.pow(top / minHz, row / height) * size / rate)
        const pixels = new Uint8Array(width * height)
        const envelope: Array<number> = []
        const magnitude = new Float64Array(size / 2)
        for (let column = 0; column < width; column++) {
            const centre = Math.floor((column + 0.5) * frames / width)
            const first = centre - size / 2
            let squares = 0
            for (let index = 0; index < size; index++) {
                const sample = first + index >= 0 && first + index < frames ? mono[first + index] : 0
                real[reversed[index]] = sample * hann[index]
                imaginary[reversed[index]] = 0
                squares += sample * sample
            }
            envelope.push(Math.round(10 * 10 * Math.log10(Math.max(squares / size, 1e-12))) / 10)
            transform()
            for (let bin = 0; bin < size / 2; bin++) {magnitude[bin] = 2 * Math.hypot(real[bin], imaginary[bin]) / windowSum}
            for (let row = 0; row < height; row++) {
                const low = edges[row], high = edges[row + 1]
                let level = 0
                if (high - low < 1) {
                    const at = Math.min(size / 2 - 2, Math.floor((low + high) / 2)), fraction = (low + high) / 2 - at
                    level = magnitude[at] * (1 - fraction) + magnitude[at + 1] * fraction
                } else {
                    for (let bin = Math.floor(low); bin < Math.min(size / 2, Math.ceil(high)); bin++) {level = Math.max(level, magnitude[bin])}
                }
                const db = 20 * Math.log10(Math.max(level, 1e-12))
                pixels[(height - 1 - row) * width + column] = Math.round(255 * Math.min(1, Math.max(0, 1 - db / floorDb)))
            }
        }
        let binary = ""
        for (let index = 0; index < pixels.length; index += 8192) {
            binary += String.fromCharCode(...pixels.subarray(index, index + 8192))
        }
        return {width, height, minHz, maxHz: top, floorDb, seconds: frames / rate, pixels: btoa(binary), envelope}
    }

    const source = (name: string, value: { toString(): string }): string => `const ${name} = ${value.toString()}`

    // the `mcp` global: built-in helpers, `measure` with the project's grid, and the user's saved helpers
    export const prelude = (saved: ReadonlyArray<{ name: string, source: string }>): string => [
        "const mcp = (() => {",
        source("timeline", timeline),
        source("isolate", isolate),
        source("sanitize", sanitize),
        source("placeSanitized", placeSanitized),
        "const place = (track, events, options) => placeSanitized(track, sanitize(events), options)",
        source("pitchOf", pitchOf),
        source("spectrogram", spectrogram),
        source("measureAudio", AudioAnalysis.measure),
        "const measure = (audio, project, fromBar = 1) => measureAudio(audio.frames, audio.sampleRate, "
        + "timeline(project).grid(fromBar, audio.numberOfFrames / audio.sampleRate + 1))",
        ...saved.map(({name, source: code}) => `const ${name} = (${code})`),
        `return {timeline, isolate, sanitize, place, pitchOf, spectrogram, measure${saved.map(({name}) => `, ${name}`).join("")}}`,
        "})();"
    ].join("\n")
}
