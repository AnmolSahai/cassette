interface Boundary {
  end: number
}

/**
 * SSE events are separated by a blank line. A trailing delimiter does not create
 * an extra empty event, so record and replay split the same body the same way.
 */
function findSseBoundary(input: string): Boundary | undefined {
  const crlf = input.indexOf("\r\n\r\n")
  const lf = input.indexOf("\n\n")
  if (crlf === -1 && lf === -1) {
    return undefined
  }
  if (crlf === -1) {
    return { end: lf + 2 }
  }
  if (lf === -1) {
    return { end: crlf + 4 }
  }
  return crlf < lf ? { end: crlf + 4 } : { end: lf + 2 }
}

export function splitSseEvents(payload: string): string[] {
  if (payload.length === 0) {
    return []
  }
  const events: string[] = []
  let rest = payload
  for (;;) {
    const boundary = findSseBoundary(rest)
    if (boundary === undefined) {
      if (rest.length > 0) {
        events.push(rest)
      }
      return events
    }
    events.push(rest.slice(0, boundary.end))
    rest = rest.slice(boundary.end)
  }
}
