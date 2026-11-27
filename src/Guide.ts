import {isDefined} from "@opendaw/lib-std"
import {SavedHelper} from "./HelperStore"

// Measured behaviour of the studio, collected while composing through the bridge
export namespace Guide {
    const Topics: Record<string, ReadonlyArray<string>> = {
        workflow: [
            "Audition in a scratch project: openDAW.newProject() plus project.mixdown({range, tail}) renders offline inside a read-only script, and renders are deterministic, so two renders can be subtracted.",
            "getProject() returns a private copy: change it freely (mute, delete regions after a range, switch effects off) and never call openInStudio to keep the studio untouched.",
            "A run_script call has 120 s unless timeoutSeconds says more (up to 600). Rendering is the slow part, so render bar ranges and keep tail small.",
            "Build big edits as one preview, then apply it by scriptId. Every applied openInStudio is one undo step.",
            "After a build, call analyze_levels for the balance, analyze_audio over the song in sections for levels per bar, and render_spectrogram where something may be harsh, muddy or pumping.",
            "The limiter flattens a mix to one level: sections where the bass doubles in octaves or the kick is absent can come out louder than the chorus. Fix with a volume lane per section."
        ],
        notes: [
            "Never strike a pitch while its previous note is still held: on plugin instruments the first note's end silences the later one. mcp.place and mcp.sanitize end such notes 20 ppqn early.",
            "A render or playback that starts mid-note does not sound that note. Prefer pad strikes of one or two bars over very long notes.",
            "NoteEvent.cents is honoured by Vaporisateur, Tubular, Neon, Nano and Cubed (a +40 cent note measured 39.7 to 40.2), so an arrangement can be put in just intonation per note.",
            "playCount splits the note's duration into equal repeats (ratchets). playCurve above 0 accelerates them, below 0 slows them.",
            "Swing written into the positions (odd 16ths late by about 0.2 of a step) is predictable. The groove amount scale has not been measured.",
            "Cubed (303): with every pattern step inactive it plays the notes of its track at the written octave. Velocity 1.0 is an accent and a note overlapping the next one slides. With active steps its own pattern plays, also past the range end."
        ],
        instruments: [
            "Built-in synths at the same unit volume differ by about 20 dB (a Vaporisateur sine sub near -18 dBFS RMS, Cubed or a mono Vaporisateur lead near -40). Measure each unit alone before balancing.",
            "Vaporisateur: a sine pluck with a short decay leaves a DC offset, a Revamp's default high-pass removes it. As a mono reese, lfo.targetCutoff 0.25 on a 4-pole filter dipped the level 9 dB; about 0.1 and root notes only kept it even. Its noise generator is not rendered.",
            "Neon defaults to a plain saw. Resonance waves (wave1 5 to 7) put over half the energy above 2 kHz. A saw with DCW level near 30 is mellow, about -17 dBFS RMS sustained at unit volume 0.",
            "Tubular: algorithm 4 is three carrier/modulator pairs. Release rate4 52 fades about 84 dB/s, 40 gives a 2 to 3 s tail.",
            "Nano with stock samples at rootKey 60: ToyPiano is 11 cents sharp (tune -11), Rhode is in tune but quiet, TR-808 Mid Conga is 16 cents flat, Low Conga is F#3, Hi Conga F#4 24 cents sharp. Check others with mcp.pitchOf.",
            "Playfield: a slot with gate 1 and slot attack/release plays one baked chord sample per note, a pad player for synthesised chords.",
            "Tape: flutter, wow, noise and saturation are stored but not rendered. For warble, resample the part in the script with a moving read position, the same wow on both channels."
        ],
        drums: [
            "Break slicing that measured 98-100% on the 16th grid: one Playfield slot per 16th of the loop (sampleStart i/slices, sampleEnd 1, gate 1, exclude true, release 0.012), slot pitch 1200*log2(projectBpm/sampleBpm) cents, the note length choosing how much plays. Render the loop through a Nano first and move each start to the energy rise within 10 ms of the grid.",
            "Stock 'Tumu Break' (175 BPM, 4 bars): kick on step 0 of each bar, snares on steps 4 and 10, hats on the even steps between. 'Jungle Blade' and 'Variation' are cleaner two-step patterns.",
            "Sidechain: compressor.sideChain = a Playfield slot works offline. The detector sees the slot before the unit fader: a 909 kick at slot volume -4 reads about -12 dB, so set the threshold near -23 for about 5 dB of ducking. Threshold -30 at ratio 8 ducked 20 to 30 dB and never recovered.",
            "Sampled one-shots in a Playfield peak at 0 dBFS at velocity 1 and scale linearly with velocity."
        ],
        mixing: [
            "Projects made before lookahead became the default can have the master Maximizer's lookahead off, which lets peaks through (+1.3 dBFS measured). Switch it on, threshold about -1.5, output -0.3.",
            "analyze_audio and analyze_levels can bypass the master chain (master false) and the aux returns (sends false). Without that, a solo reading includes the limiter's makeup gain and every aux return.",
            "A muted unit's pre-fader sends still reach the aux. The analysis tools remove the sends of units left out. A unit at volume -96 with mode 'pre' sends is a wet-only throw.",
            "A new Revamp has its high-pass (40 Hz) and low-pass (15 kHz) enabled and the other bands off. Effects are appended unless an index is given. Put a sweep filter after any waveshaper.",
            "Muting a unit saves no CPU, unit.instrument.enabled = false does. To freeze a heavy unit render it alone, addSample, play it from a Tape unit with an audio region (playback 'no-sync') and switch the instrument off."
        ],
        automation: [
            "unit.addValueTrack(target, 'path').addRegion({position, duration, loopDuration}).addEvents([{position, value, interpolation}]). Values are 0 to 1: convert with track.toValue(-12) for dB, toValue(500) for Hz, and fromValue back.",
            "Before the first automation region the parameter's own value applies, after a region its last value holds. Always pass loopDuration equal to duration.",
            "Tempo automation is linear in bpm between events and a jump works (an event 1 ppqn before the next). mcp.timeline(project) turns positions into seconds the same way; analyze_audio and render_spectrogram follow it.",
            "An endless accelerando (Risset rhythm): four layers at periods 2, 1, 1/2 and 1/4 beat with gain sin^2(pi*(k+t)/4) and pitch base+12*(k+t) while the tempo doubles over the cycle and jumps back.",
            "project.timeSignature = {numerator: 6, denominator: 8} works: bars are 2880 ppqn and the tools count bars in that signature."
        ],
        samples: [
            "openDAW.addSample(audio, name) stores the sample in the user's library. In a preview it is stored for the run only and deleted afterwards, so applying adds it for good. The same audio always gets the same uuid, a different name does not make a new sample: change the audio or reuse the existing one from listSamples().",
            "openDAW.removeSamples(samples) deletes unused user samples after the user approves in the studio.",
            "Synthesised samples are cheap: 25 samples including nine 6.6 s stereo pads took about 4 s. A 177 s stereo stem at 32 kHz with about 1000 additive notes took about 5 s.",
            "FFT.process is unnormalised and FFT.inverse divides by N. A paulstretch (8192 window at 32 kHz, random phases, hop W/4) of six notes to 12.5 s each took under 1 s. A pitch estimate on such a random-phase tone jitters about 15 cents per window, so average many.",
            "Stock vocal 'Skyence BuryMe Vocals 140bpm Bbmin' (16 bars, in tune within 10 cents): phrase 1 in bars 1-7, phrase 2 in bars 8-13, held notes usable as chops: Bb3 (bar 3 steps 10-15), Db4 (bar 3 steps 0-7), Eb4 (bar 6), F4 (bar 5), Ab4 (bar 2 steps 1-6), Bb4 (bar 9 step 8 to bar 10 step 8). A Nano with oneShot at 140 BPM keeps it on the grid.",
            "To find a sung melody render the sample through a Nano and call mcp.pitchOf per 16th step."
        ]
    }

    const HelperLines: ReadonlyArray<string> = [
        "Every run_script has a global `mcp` (do not declare your own `mcp`):",
        "- mcp.timeline(project): {bpmAt(ppqn), secondsAt(ppqn), barPosition(bar from 1), grid(fromBar, seconds)}, following tempo automation and signature changes.",
        "- mcp.measure(audio, project, fromBar = 1): what analyze_audio reports (levels, loudness, bands, clicks, onsets) for an AudioData from mixdown.",
        "- mcp.isolate(project, {units, master, sends}): mutes everything but the units (labels or uuids) in a private copy. Returns the labels that sound.",
        "- mcp.sanitize(notes) and mcp.place(track, notes, {bars = 4, bar = 3840, label, hue}): fix restruck pitches and put notes into regions of `bars` bars. Returns the region count.",
        "- mcp.pitchOf(audio, {from = 0, seconds = 0.5}): {hz, midi, note, cents, clarity} of a steady tone.",
        "- mcp.spectrogram(audio, {width, height, minHz, maxHz, floorDb}): what render_spectrogram draws, as bytes.",
        "Save your own with save_helper, they become mcp.<name>."
    ]

    export const topics = (): ReadonlyArray<string> => [...Object.keys(Topics), "helpers"]

    export const describe = (topic: string, saved: ReadonlyArray<SavedHelper>): string => {
        if (topic === "helpers") {
            return [...HelperLines, ...(saved.length === 0 ? ["No helpers are saved yet."]
                : ["Saved helpers:", ...saved.map(({name, description}) => `- mcp.${name}: ${description}`)])].join("\n")
        }
        const lines = Topics[topic]
        if (!isDefined(lines)) {return `No topic '${topic}'. Topics: ${topics().join(", ")}.`}
        return lines.map(line => `- ${line}`).join("\n")
    }
}
