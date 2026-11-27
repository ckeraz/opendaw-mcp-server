import {readFileSync, statSync} from "node:fs"
import {basename, resolve} from "node:path"
import {tryCatch} from "@opendaw/lib-std"

// Reads a WebCLAP bundle from disk for the studio to import
export namespace PluginBundle {
    export const MaxBytes = 64 * 1024 * 1024
    const Extensions: ReadonlyArray<string> = [".tar.gz", ".tgz", ".wasm"]

    export type Loaded = { fileName: string, base64: string, bytes: number }

    const fail = (message: string): never => {throw new Error(message)}

    export const load = (path: string): Loaded => {
        const absolute = resolve(path)
        if (!Extensions.some(extension => absolute.toLowerCase().endsWith(extension))) {
            return fail(`'${path}' is not a WebCLAP bundle (${Extensions.join(", ")})`)
        }
        const stats = tryCatch(() => statSync(absolute))
        if (stats.status === "failure" || !stats.value.isFile()) {return fail(`No file at '${absolute}'`)}
        if (stats.value.size > MaxBytes) {return fail(`'${path}' is larger than ${MaxBytes / 1024 / 1024} MB`)}
        return {fileName: basename(absolute), base64: readFileSync(absolute).toString("base64"), bytes: stats.value.size}
    }
}
