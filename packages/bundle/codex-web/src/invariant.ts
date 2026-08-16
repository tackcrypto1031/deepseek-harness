/** Package-owned invariant companion for the static Codex Web bundle. */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-codex-web'

export const name = 'codex-web-bundle-invariant'
export const inject = ['invariants']

/** No runtime invariant: static patch rows own no runtime relation beyond their mounted packages. */
const install: InvariantInstaller = () => {}

export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
