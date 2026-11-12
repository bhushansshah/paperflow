// Plain-language error messages (heuristic H9: say what went wrong and what to do next).
import { ApiError } from './api'

export interface FriendlyError {
  message: string // what happened and what to do, in the user's words
  detail?: string // the technical text, for the curious (shown small)
  retryable: boolean
}

/** null = the user cancelled the request themselves (nothing to report). */
export function friendlyError(err: unknown): FriendlyError | null {
  if (err instanceof DOMException && err.name === 'AbortError') return null
  const raw = err instanceof Error ? err.message : String(err)
  const status = err instanceof ApiError ? err.status : 0
  const has = (...words: string[]) => words.some((w) => raw.toLowerCase().includes(w.toLowerCase()))

  if (status === 499 || has('Cancelled')) return null
  if (err instanceof TypeError || has('Failed to fetch', 'NetworkError')) {
    return { message: 'PaperFlow’s server is not responding. Make sure it is running, then try again.', detail: raw, retryable: true }
  }
  if (has('RateLimit', 'rate limit', '429')) {
    return { message: 'The AI service is busy right now. Wait a minute, then try again.', detail: raw, retryable: true }
  }
  if (has('API key', 'MissingAPIKey', 'api_key')) {
    return { message: 'This model has no API key set up. Pick another model in Settings.', detail: raw, retryable: false }
  }
  if (has('Timeout', 'timed out', 'APIConnectionError', 'connection')) {
    return { message: 'Could not reach the AI service. Check your internet connection and try again.', detail: raw, retryable: true }
  }
  if (has('already has follow-up')) {
    return { message: 'This card already has suggested follow-ups: pick one of its dots.', retryable: false }
  }
  if (has('Answer this node first')) return { message: 'Answer this question first, then ask for follow-ups.', retryable: false }
  if (has('does not answer this question')) {
    return { message: 'The paper does not answer this question, so there is nothing to build on. Edit the question to try again.', retryable: false }
  }
  if (has('Maximum depth')) return { message: 'This branch is as deep as PaperFlow goes. Explore another branch.', retryable: false }
  if (has('Choose the paper type')) return { message: 'Choose the paper type first (button at the top).', retryable: false }
  if (status === 404 || has('not found')) {
    return { message: 'This item no longer exists. It may have been deleted; reload the graph.', detail: raw, retryable: false }
  }
  if (has('Model call failed', 'invalid_output', 'ValidationError')) {
    return { message: 'The AI gave an answer PaperFlow could not use. Try again, or pick another model in Settings.', detail: raw, retryable: true }
  }
  return { message: 'Something went wrong. Try again.', detail: raw, retryable: true }
}
