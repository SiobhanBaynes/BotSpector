import type { DiffLine } from '../../../shared/types'

interface Props {
  lines: DiffLine[]
  /** Optional line number in the "new" file to highlight. */
  highlightNewLine?: number | null
  leftSide?: boolean
  onPickLine?: (line: number) => void
}

/** Renders an array of diff lines with old/new gutters and +/- markers. */
export function DiffView({
  lines,
  highlightNewLine = null,
  leftSide,
  onPickLine
}: Props): JSX.Element {
  return (
    <pre className="code-block">
      {lines.map((ln, i) => {
        if (ln.kind === 'gap') {
          return (
            <div key={i} className="code-line gap">
              <span className="gap-text">{ln.text}</span>
            </div>
          )
        }
        const line = leftSide ? ln.oldLine : ln.newLine
        const isTarget = line !== null && line === highlightNewLine
        const pick =
          onPickLine && line != null ? (
            <button
              className="ln pick-line"
              aria-label={`Choose line ${line}`}
              onClick={() => onPickLine(line)}
            >
              {line}
            </button>
          ) : null
        const sign = ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '
        return (
          <div key={i} className={`code-line ${ln.kind}${isTarget ? ' target' : ''}`}>
            {leftSide && pick ? pick : <span className="ln">{ln.oldLine ?? ''}</span>}
            {!leftSide && pick ? pick : <span className="ln">{ln.newLine ?? ''}</span>}
            <span className="sign">{sign}</span>
            <span className="lc">{ln.text === '' ? ' ' : ln.text}</span>
          </div>
        )
      })}
    </pre>
  )
}
