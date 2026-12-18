/**
 * env.js — read SwiftBrowse configuration from the environment.
 *
 * Every variable is read as `SWIFTBROWSE_<NAME>`, falling back to the legacy
 * `BAREBROWSE_<NAME>` so configurations written for BareBrowse keep working.
 */

/**
 * @param {string} name - variable name without prefix, e.g. 'ENGINE'
 * @returns {string | undefined}
 */
export function env(name) {
  return process.env[`SWIFTBROWSE_${name}`] ?? process.env[`BAREBROWSE_${name}`];
}
