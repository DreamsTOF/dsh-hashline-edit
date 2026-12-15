/**
 * Lesson delivery state for one Agent.
 *
 * The batching lesson is delivered once as a user-role message through
 * `agent/pre-step` and committed as a `user/message` event. The Host tracks the
 * model-visible surface as ordered nodes: a compaction replaces a shadowed range
 * with a summary `user/message` (`compaction/summary`), or a model-free prune
 * replaces it (`compaction/prune`). Both events list the exact shadowed seqs, so
 * a lesson that was taught can vanish from the surface while the flag still says
 * taught. Tracking the committed seq lets the hook deliver the lesson again
 * exactly when that message was shadowed.
 *
 * @module lib/guidance-state
 */

/** Fresh state for an Agent that has not delivered the lesson yet. */
export function createLessonState() {
  return { taught: false, pendingId: undefined, seq: undefined }
}

/**
 * Record the message a pre-step just queued. The lesson counts as taught only
 * once the Host commits that exact message and its seq is known.
 * @param state - the Agent's lesson state.
 * @param messageId - id of the queued guidance message.
 */
export function noteLessonQueued(state, messageId) {
  state.pendingId = messageId
  state.seq = undefined
}

/**
 * Apply one committed Session event to an Agent's lesson state.
 * @param state - the Agent's lesson state.
 * @param event - committed SessionEvent.
 * @returns `committed`, `shadowed`, or `ignored`.
 */
export function observeLessonEvent(state, event) {
  const type = event?.type
  if (type === 'user/message') {
    if (state.pendingId === undefined || event.data?.id !== state.pendingId) return 'ignored'
    state.taught = true
    state.seq = event.seq
    state.pendingId = undefined
    return 'committed'
  }
  if (type !== 'compaction/summary' && type !== 'compaction/prune') return 'ignored'
  const shadowed = event.data?.shadowedSeqs
  if (!Array.isArray(shadowed) || state.seq === undefined) return 'ignored'
  if (!shadowed.includes(state.seq)) return 'ignored'
  state.taught = false
  state.seq = undefined
  state.pendingId = undefined
  return 'shadowed'
}

/**
 * Whether the next admitted pre-step should deliver the lesson.
 * @param state - the Agent's lesson state.
 * @returns true until the lesson is committed and not shadowed.
 */
export function lessonNeeded(state) {
  return !state.taught
}
