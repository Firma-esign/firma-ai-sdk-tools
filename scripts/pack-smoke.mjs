// Pack-and-require smoke: packs the package the way `npm publish` would, installs the tarball
// into a throwaway consumer, and loads it with both `require()` and `import()`. Run after
// `npm run build`. CommonJS consumers (TypeScript with `module: commonjs`, Jest in CJS mode,
// Node 22's require(esm)) need the `default` export condition; this proves it works from the
// published file list, not from the source tree.
import {execFileSync} from "node:child_process"
import {mkdirSync, mkdtempSync, rmSync, symlinkSync} from "node:fs"
import {tmpdir} from "node:os"
import {dirname, join, resolve} from "node:path"
import {fileURLToPath} from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const work = mkdtempSync(join(tmpdir(), "firma-ai-sdk-tools-pack-"))
let failures = 0

function check(label, fn) {
    try {
        const detail = fn()
        console.log(`PASS ${label}${detail ? `: ${detail}` : ""}`)
    } catch (error) {
        failures += 1
        const output = [error?.stdout, error?.stderr].filter(Boolean).join("\n").trim()
        console.log(`FAIL ${label}: ${output || error?.message || error}`)
    }
}

try {
    const packed = JSON.parse(
        execFileSync("npm", ["pack", "--json", "--pack-destination", work], {cwd: root, encoding: "utf8"})
    )[0]
    const files = packed.files.map((file) => file.path)

    check("tarball contents", () => {
        for (const required of ["package.json", "README.md", "LICENSE", "dist/index.js", "dist/index.d.ts"]) {
            if (!files.includes(required)) throw new Error(`missing ${required}`)
        }
        const stray = files.filter((path) => !/^(package\.json|README\.md|LICENSE|dist\/)/.test(path))
        if (stray.length > 0) throw new Error(`unexpected files: ${stray.join(", ")}`)
        return `${packed.filename}, ${files.length} files`
    })

    const consumer = join(work, "consumer")
    const target = join(consumer, "node_modules", "@firma-dev", "ai-sdk-tools")
    mkdirSync(target, {recursive: true})
    execFileSync("tar", ["-xzf", join(work, packed.filename), "-C", target, "--strip-components=1"])
    // Peer dependencies come from this repo's devDependencies.
    for (const peer of ["ai", "zod"]) {
        symlinkSync(join(root, "node_modules", peer), join(consumer, "node_modules", peer), "dir")
    }

    const probe = (loader) =>
        `const m = ${loader};` +
        "if (typeof m.firmaTools !== 'function') throw new Error('firmaTools is not a function');" +
        "const names = Object.keys(m.firmaTools({apiKey: 'pack-smoke'})).sort();" +
        "if (names.length !== 8) throw new Error('expected 8 tools, got ' + names.join(','));" +
        "if (typeof m.FirmaApiError !== 'function') throw new Error('FirmaApiError missing');" +
        "console.log(names.join(','));"

    check("require('@firma-dev/ai-sdk-tools')", () =>
        execFileSync(process.execPath, ["-e", probe("require('@firma-dev/ai-sdk-tools')")], {
            cwd: consumer,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim()
    )
    check("import('@firma-dev/ai-sdk-tools')", () =>
        execFileSync(
            process.execPath,
            ["--input-type=module", "-e", probe("await import('@firma-dev/ai-sdk-tools')")],
            {cwd: consumer, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}
        ).trim()
    )
} finally {
    rmSync(work, {recursive: true, force: true})
}

console.log(failures === 0 ? "PACK SMOKE OK" : `PACK SMOKE FAILED (${failures})`)
process.exit(failures === 0 ? 0 : 1)
