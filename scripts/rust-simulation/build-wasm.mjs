// Vite fingerprints the generated module just like any other static asset.
// Cargo also tracks include_str! data and the lockfile on incremental builds.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const target = 'rust/simulator/target'
const result = spawnSync('cargo', [
  'rustc', '--manifest-path', 'rust/simulator/Cargo.toml', '--lib',
  '--locked', '--release', '--target-dir', target, '--target', 'wasm32-unknown-unknown',
  '--crate-type', 'cdylib', '--', '-C', 'link-arg=-zstack-size=8388608',
], { cwd: root, stdio: 'inherit', windowsHide: true })
if (result.error || result.status !== 0) {
  console.error(result.error?.message ?? 'Rust WebAssembly 构建失败。请安装 Rust 并运行 rustup target add wasm32-unknown-unknown。')
  process.exit(result.status || 1)
}
const module = new WebAssembly.Module(readFileSync(new URL('../../rust/simulator/target/wasm32-unknown-unknown/release/riic_simulator.wasm', import.meta.url)))
// No WASI, filesystem or network is needed by the simulation.
for (const item of WebAssembly.Module.imports(module)) {
  if (item.module !== 'riic' || !['progress', 'now'].includes(item.name) || item.kind !== 'function') {
    throw new Error('Unexpected simulation import ' + item.module + '.' + item.name)
  }
}
