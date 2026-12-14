import type { TokenRequest, TokenResult } from './grammar'

// Isolate imported regular expressions and stop slow or obsolete jobs.
export function tokenize(request: TokenRequest, done: (result: TokenResult) => void) {
  const worker = new Worker(new URL('./tokenizer.worker.ts', import.meta.url), { type: 'module' })
  const timer = setTimeout(() => fail('Grammar timed out.'), 5000)
  function stop() {
    clearTimeout(timer)
    worker.terminate()
  }
  function fail(error: string) {
    stop()
    done({ spans: [], error })
  }
  worker.onerror = event => fail(event.message || 'Unable to load the TextMate engine.')
  worker.onmessage = ({ data }: MessageEvent<TokenResult>) => {
    stop()
    done(data)
  }
  worker.postMessage(request)
  return stop
}
