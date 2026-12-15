/**
 * Report when the effective PTC program deadline is below the provider ceiling.
 *
 * The preset makes `ask_user_question` block until the user answers, so the only
 * thing that can end that wait is the enclosing `run_code` program's deadline.
 * The bundle patch asks for the ceiling; a profile patch is applied after every
 * bundle layer and can lower it again, which silently caps every question. The
 * check stays pure so it is testable without a host.
 */

/** Largest timer delay the host accepts, and the value the bundle patch requests. */
export const PTC_DEADLINE_CEILING_MS = 2_147_483_647

/**
 * Describe a PTC deadline that cannot outlast a blocking question.
 * @param timeout - The runtime's `timeout` descriptor, or undefined without a runtime.
 * @returns A warning message when the deadline is below the ceiling, else undefined.
 */
export function describePtcDeadlineShortfall(timeout) {
  if (timeout === null || typeof timeout !== 'object') return undefined
  const { defaultMs, maxMs } = timeout
  if (typeof defaultMs !== 'number' || typeof maxMs !== 'number') return undefined
  if (defaultMs >= PTC_DEADLINE_CEILING_MS && maxMs >= PTC_DEADLINE_CEILING_MS) return undefined
  return `the PTC program deadline is ${defaultMs}ms (cap ${maxMs}ms), below the ${PTC_DEADLINE_CEILING_MS}ms ceiling; `
    + 'a profile patch overrides the plugin default, and that deadline ends every ask_user_question wait still unanswered'
}
