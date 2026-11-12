import { useEffect, useState } from 'react'

/** Seconds since `since`, updated every second: status of long requests (heuristic H1). */
export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  return <span className="elapsed">{Math.max(0, Math.round((now - since) / 1000))} s</span>
}
