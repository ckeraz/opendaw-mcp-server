import {int} from "@opendaw/lib-std"

// Measurements of rendered audio. Levels are dBFS.
export namespace AudioAnalysis {
    // start times in seconds of each bar and each 16th from the start of the render, the last entry ends the grid
    export type Options = { bars: ReadonlyArray<number>, steps: ReadonlyArray<number>, firstBar: int }
    export type Channel = { peakDb: number, rmsDb: number, dc: number }
    export type BarLevel = { bar: int, bars: int, rmsDb: number, peakDb: number, lufs: number }
    export type Loudness = { integrated: number, shortTermMax: number }
    export type Click = { seconds: number, bar: int, step: int, ratio: number }
    export type Onsets = { count: int, onGrid: int, medianOffsetMs: number }
    export type Bands = { low: number, lowMid: number, highMid: number, high: number }

    export type Report = {
        seconds: number
        silent: boolean
        peakDb: number
        rmsDb: number
        crestDb: number
        loudness: Loudness
        clipped: int
        correlation: number
        channels: ReadonlyArray<Channel>
        bands: Bands
        levels: ReadonlyArray<BarLevel>
        clicks: ReadonlyArray<Click>
        onsets: Onsets
    }

    // Its source is sent to the studio and runs there: it must not use anything declared outside itself
    export const measure = (channels: ReadonlyArray<ArrayLike<number>>, sampleRate: number, options: Options): Report => {
        const frames = channels.length === 0 ? 0 : channels[0].length
        const left = channels[0]
        const right = channels.length > 1 ? channels[1] : channels[0]
        const round = (value: number, digits: number): number => {
            const scale = Math.pow(10, digits)
            return Math.round(value * scale) / scale
        }
        const toDb = (value: number): number => round(20 * Math.log10(Math.max(value, 1e-10)), 1)
        const mono = new Float32Array(frames)
        const stats = [left, right].map(samples => {
            let peak = 0, squares = 0, sum = 0
            for (let index = 0; index < frames; index++) {
                const sample = samples[index]
                const magnitude = Math.abs(sample)
                if (magnitude > peak) {peak = magnitude}
                squares += sample * sample
                sum += sample
            }
            return {peak, squares, sum}
        })
        let clipped = 0, cross = 0
        for (let index = 0; index < frames; index++) {
            const leftSample = left[index], rightSample = right[index]
            if (Math.abs(leftSample) >= 0.999 || Math.abs(rightSample) >= 0.999) {clipped++}
            cross += leftSample * rightSample
            mono[index] = (leftSample + rightSample) * 0.5
        }
        const count = Math.max(1, frames)
        const peak = Math.max(stats[0].peak, stats[1].peak)
        const rms = Math.sqrt((stats[0].squares + stats[1].squares) / (2 * count))
        const energyProduct = Math.sqrt(stats[0].squares * stats[1].squares)
        // two cascaded one-pole filters per crossover, so the band shares are approximate
        const split = (hz: number): Float32Array => {
            const pole = 1 - Math.exp(-2 * Math.PI * Math.min(hz, sampleRate * 0.45) / sampleRate)
            const output = new Float32Array(frames)
            let first = 0, second = 0
            for (let index = 0; index < frames; index++) {
                first += (mono[index] - first) * pole
                second += (first - second) * pole
                output[index] = second
            }
            return output
        }
        const below200 = split(200), below2000 = split(2000), below8000 = split(8000)
        const energy = [0, 0, 0, 0]
        for (let index = 0; index < frames; index++) {
            const low = below200[index], lowMid = below2000[index] - low
            const highMid = below8000[index] - below2000[index], high = mono[index] - below8000[index]
            energy[0] += low * low
            energy[1] += lowMid * lowMid
            energy[2] += highMid * highMid
            energy[3] += high * high
        }
        const totalEnergy = Math.max(1e-20, energy[0] + energy[1] + energy[2] + energy[3])
        const share = (value: number): number => round(100 * value / totalEnergy, 1)
        // ITU-R BS.1770 K-weighting: a high shelf, then a high-pass
        const kWeighted = (samples: ArrayLike<number>): Float32Array => {
            const output = new Float32Array(frames)
            const biquad = (input: ArrayLike<number>, target: Float32Array, b0: number, b1: number, b2: number, a1: number, a2: number): void => {
                let x1 = 0, x2 = 0, y1 = 0, y2 = 0
                for (let index = 0; index < frames; index++) {
                    const x0 = input[index], y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
                    x2 = x1
                    x1 = x0
                    y2 = y1
                    y1 = y0
                    target[index] = y0
                }
            }
            const shelfK = Math.tan(Math.PI * 1681.974450955532 / sampleRate), shelfQ = 0.7071752369554196
            const vh = Math.pow(10, 3.999843853973347 / 20), vb = Math.pow(vh, 0.4996667741545416)
            const shelfA0 = 1 + shelfK / shelfQ + shelfK * shelfK
            biquad(samples, output, (vh + vb * shelfK / shelfQ + shelfK * shelfK) / shelfA0, 2 * (shelfK * shelfK - vh) / shelfA0,
                (vh - vb * shelfK / shelfQ + shelfK * shelfK) / shelfA0, 2 * (shelfK * shelfK - 1) / shelfA0,
                (1 - shelfK / shelfQ + shelfK * shelfK) / shelfA0)
            const passK = Math.tan(Math.PI * 38.13547087602444 / sampleRate), passQ = 0.5003270373238773
            const passA0 = 1 + passK / passQ + passK * passK
            biquad(output, output, 1, -2, 1, 2 * (passK * passK - 1) / passA0, (1 - passK / passQ + passK * passK) / passA0)
            return output
        }
        const weighted = [kWeighted(left), kWeighted(right)]
        const weightedPower = new Float64Array(frames + 1)
        for (let index = 0; index < frames; index++) {
            weightedPower[index + 1] = weightedPower[index] + weighted[0][index] * weighted[0][index] + weighted[1][index] * weighted[1][index]
        }
        const lufsOf = (from: number, to: number): number => {
            const power = (weightedPower[Math.min(frames, to)] - weightedPower[Math.max(0, from)]) / Math.max(1, to - from)
            return -0.691 + 10 * Math.log10(Math.max(power, 1e-12))
        }
        const blockFrames = Math.round(0.4 * sampleRate), blockHop = Math.round(0.1 * sampleRate)
        const blocks: Array<number> = []
        for (let from = 0; from + blockFrames <= frames; from += blockHop) {blocks.push(lufsOf(from, from + blockFrames))}
        const gated = (threshold: number): Array<number> => blocks.filter(value => value > threshold)
        const meanLufs = (values: ReadonlyArray<number>): number => values.length === 0 ? -70
            : 10 * Math.log10(values.reduce((sum, value) => sum + Math.pow(10, value / 10), 0) / values.length)
        const absolute = gated(-70)
        const integrated = absolute.length === 0 ? -70 : meanLufs(gated(meanLufs(absolute) - 10))
        const shortFrames = Math.min(frames, 3 * sampleRate)
        let shortTermMax = lufsOf(0, shortFrames)
        for (let from = blockHop; from + shortFrames <= frames; from += blockHop) {
            shortTermMax = Math.max(shortTermMax, lufsOf(from, from + shortFrames))
        }
        const barStarts = options.bars
        const frameAt = (seconds: number): number => Math.min(frames, Math.max(0, Math.round(seconds * sampleRate)))
        const barCount = Math.max(1, barStarts.slice(0, -1).filter(seconds => frameAt(seconds) < frames).length)
        const group = Math.ceil(barCount / 48)
        const levels: Array<BarLevel> = []
        for (let first = 0; first < barCount; first += group) {
            const from = frameAt(barStarts[first])
            const to = first + group >= barCount ? frames : frameAt(barStarts[first + group])
            let squares = 0, levelPeak = 0
            for (let index = from; index < to; index++) {
                const magnitude = Math.abs(mono[index])
                squares += magnitude * magnitude
                if (magnitude > levelPeak) {levelPeak = magnitude}
            }
            const rmsDb = toDb(Math.sqrt(squares / Math.max(1, to - from)))
            levels.push({
                bar: options.firstBar + first, bars: Math.min(group, barCount - first), rmsDb, peakDb: toDb(levelPeak),
                lufs: round(lufsOf(from, to), 1)
            })
        }
        // index of the last entry at or before `seconds`
        const below = (list: ReadonlyArray<number>, seconds: number): int => {
            let low = 0, high = list.length - 1
            while (low < high) {
                const middle = (low + high + 1) >> 1
                if (list[middle] <= seconds) {low = middle} else {high = middle - 1}
            }
            return low
        }
        const locate = (frame: number): { seconds: number, bar: int, step: int } => {
            const seconds = frame / sampleRate
            const bar = below(barStarts, seconds)
            const step = below(options.steps, seconds) - below(options.steps, barStarts[bar] + 1e-9)
            return {seconds: round(seconds, 3), bar: options.firstBar + bar, step: step + 1}
        }
        // a click is one short block whose curvature stands far above the blocks around it
        const blockSize = 256, reach = 8
        const blockCount = Math.floor(frames / blockSize)
        const curvature = new Float32Array(blockCount)
        const curvatureAt = new Int32Array(blockCount)
        for (let block = 0; block < blockCount; block++) {
            const from = Math.max(1, block * blockSize), to = Math.min(frames - 1, (block + 1) * blockSize)
            let highest = 0, at = from
            for (let index = from; index < to; index++) {
                const value = Math.abs(mono[index + 1] - 2 * mono[index] + mono[index - 1])
                if (value > highest) {
                    highest = value
                    at = index
                }
            }
            curvature[block] = highest
            curvatureAt[block] = at
        }
        const found: Array<Click> = []
        for (let block = 0; block < blockCount; block++) {
            if (curvature[block] < 0.002) {continue}
            const around: Array<number> = []
            for (let other = Math.max(0, block - reach); other <= Math.min(blockCount - 1, block + reach); other++) {
                if (Math.abs(other - block) > 1) {around.push(curvature[other])}
            }
            if (around.length < 4) {continue}
            around.sort((first, second) => first - second)
            const usual = Math.max(around[around.length >> 1], 1e-6)
            const ratio = curvature[block] / usual
            if (ratio < 10) {continue}
            const place = locate(curvatureAt[block])
            if (found.length > 0 && place.seconds - found[found.length - 1].seconds < 2 * blockSize / sampleRate) {
                if (ratio > found[found.length - 1].ratio) {found[found.length - 1] = {...place, ratio: round(ratio, 1)}}
                continue
            }
            found.push({...place, ratio: round(ratio, 1)})
        }
        const clicks = found.sort((first, second) => second.ratio - first.ratio).slice(0, 12)
            .sort((first, second) => first.seconds - second.seconds)
        // onsets: the level of a 5 ms hop jumps above the hops before it
        const hop = Math.max(1, Math.round(sampleRate * 0.005))
        const hops = Math.floor(frames / hop)
        const envelope = new Float32Array(hops)
        for (let index = 0; index < hops; index++) {
            let squares = 0
            for (let offset = 0; offset < hop; offset++) {
                const sample = mono[index * hop + offset]
                squares += sample * sample
            }
            envelope[index] = Math.sqrt(squares / hop)
        }
        const floor = Math.max(peak * 0.02, 1e-5)
        const offsets: Array<number> = []
        let lastOnset = -100
        for (let index = 4; index < hops; index++) {
            const before = (envelope[index - 1] + envelope[index - 2] + envelope[index - 3] + envelope[index - 4]) / 4
            if (envelope[index] < floor || envelope[index] < before * 1.8 + floor * 0.5 || index - lastOnset < 10) {continue}
            lastOnset = index
            const seconds = index * hop / sampleRate
            const step = below(options.steps, seconds), next = options.steps[Math.min(options.steps.length - 1, step + 1)]
            const nearest = Math.abs(next - seconds) < Math.abs(seconds - options.steps[step]) ? next : options.steps[step]
            offsets.push((seconds - nearest) * 1000)
        }
        const sortedOffsets = offsets.slice().sort((first, second) => first - second)
        return {
            seconds: round(frames / sampleRate, 2),
            silent: peak < 1e-4,
            peakDb: toDb(peak),
            rmsDb: toDb(rms),
            crestDb: round(toDb(peak) - toDb(rms), 1),
            loudness: {integrated: round(integrated, 1), shortTermMax: round(shortTermMax, 1)},
            clipped,
            correlation: energyProduct < 1e-12 ? 1 : round(cross / energyProduct, 2),
            channels: stats.map(({peak: channelPeak, squares, sum}) =>
                ({peakDb: toDb(channelPeak), rmsDb: toDb(Math.sqrt(squares / count)), dc: round(sum / count, 5)})),
            bands: {low: share(energy[0]), lowMid: share(energy[1]), highMid: share(energy[2]), high: share(energy[3])},
            levels,
            clicks,
            onsets: {
                count: offsets.length,
                onGrid: offsets.filter(offset => Math.abs(offset) <= 20).length,
                medianOffsetMs: offsets.length === 0 ? 0 : round(sortedOffsets[sortedOffsets.length >> 1], 1)
            }
        }
    }

    const signed = (value: number): string => `${value > 0 ? "+" : ""}${value}`

    export const describe = (report: Report): string => {
        if (report.silent) {return `${report.seconds} s rendered, and it is silent (peak ${report.peakDb} dBFS).`}
        const {channels: [left, right], bands, levels, clicks, onsets} = report
        return [
            `${report.seconds} s rendered. Peak ${report.peakDb} dBFS, RMS ${report.rmsDb} dBFS, crest ${report.crestDb} dB`,
            `Loudness ${report.loudness.integrated} LUFS integrated, ${report.loudness.shortTermMax} LUFS short-term maximum (3 s)`,
            `Left peak ${left.peakDb} / RMS ${left.rmsDb}, right peak ${right.peakDb} / RMS ${right.rmsDb}, `
            + `stereo correlation ${report.correlation} (1 mono, 0 wide, below 0 out of phase)`,
            report.clipped > 0 ? `Clipping: ${report.clipped} samples at full scale` : "No clipping",
            Math.max(Math.abs(left.dc), Math.abs(right.dc)) > 0.005 ? `DC offset: left ${left.dc}, right ${right.dc}` : "",
            `Energy by band (approximate): below 200 Hz ${bands.low}%, 200 Hz-2 kHz ${bands.lowMid}%, `
            + `2-8 kHz ${bands.highMid}%, above 8 kHz ${bands.high}%`,
            `Onsets: ${onsets.count}, ${onsets.count === 0 ? 0 : Math.round(100 * onsets.onGrid / onsets.count)}% within 20 ms of `
            + `the 16th-note grid, median offset ${signed(onsets.medianOffsetMs)} ms (follows the tempo automation, slow attacks land late)`,
            clicks.length === 0
                ? "No clicks found"
                : `Possible clicks (a sudden jump in the waveform, a sharp percussive hit can look the same):\n${
                    clicks.map(({seconds, bar, step, ratio}) => `  bar ${bar} step ${step} (${seconds} s): ${ratio}x the curvature around it`).join("\n")}`,
            `Level per ${levels[0].bars === 1 ? "bar" : `${levels[0].bars} bars`} as bar:RMS dBFS/loudness LUFS/crest dB: ${
                levels.map(({bar, rmsDb, peakDb, lufs}) => `${bar}:${rmsDb}/${lufs}/${Math.round((peakDb - rmsDb) * 10) / 10}`).join(" ")}`
        ].filter(line => line.length > 0).join("\n")
    }
}
