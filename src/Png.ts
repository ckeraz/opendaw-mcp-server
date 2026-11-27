import {deflateSync} from "node:zlib"
import {int} from "@opendaw/lib-std"

// Truecolour PNG without filtering, enough for generated pictures
export namespace Png {
    const crcTable = Uint32Array.from({length: 256}, (_, index) => {
        let value = index
        for (let bit = 0; bit < 8; bit++) {value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1}
        return value >>> 0
    })

    const crc = (bytes: Uint8Array): number => {
        let value = 0xFFFFFFFF
        for (const byte of bytes) {value = crcTable[(value ^ byte) & 0xFF] ^ (value >>> 8)}
        return (value ^ 0xFFFFFFFF) >>> 0
    }

    const chunk = (type: string, data: Uint8Array): Buffer => {
        const body = Buffer.concat([Buffer.from(type, "ascii"), data])
        const length = Buffer.alloc(4), checksum = Buffer.alloc(4)
        length.writeUInt32BE(data.length)
        checksum.writeUInt32BE(crc(body))
        return Buffer.concat([length, body, checksum])
    }

    // `rgb` holds three bytes per pixel, rows from the top
    export const encode = (width: int, height: int, rgb: Uint8Array): Buffer => {
        const header = Buffer.alloc(13)
        header.writeUInt32BE(width, 0)
        header.writeUInt32BE(height, 4)
        header.set([8, 2, 0, 0, 0], 8)
        const rows = Buffer.alloc(height * (width * 3 + 1))
        for (let row = 0; row < height; row++) {
            rows.set(rgb.subarray(row * width * 3, (row + 1) * width * 3), row * (width * 3 + 1) + 1)
        }
        return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
            chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array(0))])
    }
}
