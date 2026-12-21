// electron-builder afterPack hook: ad-hoc sign unsigned macOS builds.
//
// Without a signing identity electron-builder leaves the Electron binaries'
// linker signature in place, but the packed app no longer matches it
// (`codesign --verify` fails with "code has no resources but signature
// indicates they must be present"). macOS then reports a downloaded copy as
// "damaged" and users have to strip the quarantine flag in Terminal.
// An ad-hoc signature over the whole bundle makes it verify again, so
// Gatekeeper shows the ordinary "unidentified developer" prompt instead,
// which the user can allow from System Settings.
//
// Trade-off: an ad-hoc signature is tied to this build's contents, so after
// each update macOS asks once for the "Link Safe Storage" keychain item
// ("Always Allow" ends it until the next update). Only a Developer ID
// signature avoids both prompts.
//
// Signed builds (macSigned in electron-builder.config.cjs) never run this.
// Adapted from Archipelago's scripts/adhoc-sign.mjs (Apache-2.0,
// https://github.com/xianglifei/archipelago-app).
const { spawnSync } = require('node:child_process')
const { join } = require('node:path')

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const sign = spawnSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
  if (sign.status !== 0) throw new Error(`ad-hoc codesign failed (exit ${sign.status})`)
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' })
  if (verify.status !== 0) throw new Error(`ad-hoc codesign did not verify (exit ${verify.status})`)
  console.log(`  • ad-hoc signed  path=${appPath}`)
}
