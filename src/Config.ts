import {randomBytes} from "node:crypto"
import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs"
import {homedir} from "node:os"
import {join} from "node:path"
import {int, isDefined, Optional} from "@opendaw/lib-std"

export type Config = {
    port: int
    token: string
    tokenFile: Optional<string>
    origins: ReadonlyArray<string>
    timeoutMs: int
    presets: string
    helpers: string
}

export namespace Config {
    export const DefaultPort = 47110
    export const DefaultTimeoutMs = 120_000
    export const DefaultOrigins: ReadonlyArray<string> = ["https://opendaw.studio"]

    type Environment = Record<string, Optional<string>>

    const positiveInt = (value: Optional<string>, fallback: int): int => {
        const parsed = isDefined(value) ? Number.parseInt(value, 10) : Number.NaN
        return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
    }

    const configDirectory = (environment: Environment): string =>
        join(environment.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opendaw-mcp")

    const storedToken = (environment: Environment): { token: string, tokenFile: string } => {
        const directory = configDirectory(environment)
        const tokenFile = join(directory, "token")
        if (existsSync(tokenFile)) {
            const token = readFileSync(tokenFile, "utf-8").trim()
            if (token.length > 0) {return {token, tokenFile}}
        }
        const token = randomBytes(24).toString("base64url")
        mkdirSync(directory, {recursive: true, mode: 0o700})
        writeFileSync(tokenFile, `${token}\n`, {mode: 0o600})
        return {token, tokenFile}
    }

    export const load = (environment: Environment): Config => {
        const given = environment.OPENDAW_MCP_TOKEN?.trim()
        const {token, tokenFile} = isDefined(given) && given.length > 0
            ? {token: given, tokenFile: undefined}
            : storedToken(environment)
        const extraOrigins = (environment.OPENDAW_MCP_ORIGINS ?? "").split(",")
            .map(origin => origin.trim()).filter(origin => origin.length > 0)
        return {
            port: positiveInt(environment.OPENDAW_MCP_PORT, DefaultPort),
            token, tokenFile,
            origins: [...DefaultOrigins, ...extraOrigins],
            timeoutMs: positiveInt(environment.OPENDAW_MCP_TIMEOUT_MS, DefaultTimeoutMs),
            presets: environment.OPENDAW_MCP_PRESETS ?? join(configDirectory(environment), "presets"),
            helpers: join(configDirectory(environment), "helpers")
        }
    }
}
