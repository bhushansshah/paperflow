import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'

interface Choice {
  value: string
  label: string
  hint?: string
}

type Spec =
  | { kind: 'confirm'; title: string; message: ReactNode; confirmLabel: string; danger?: boolean }
  | { kind: 'prompt'; title: string; message?: ReactNode; initial: string; placeholder?: string; confirmLabel: string }
  | { kind: 'choice'; title: string; message?: ReactNode; choices: Choice[] }

export interface Dialogs {
  confirm: (opts: { title: string; message: ReactNode; confirmLabel?: string; danger?: boolean }) => Promise<boolean>
  prompt: (opts: { title: string; message?: ReactNode; initial?: string; placeholder?: string; confirmLabel?: string }) => Promise<string | null>
  choose: (opts: { title: string; message?: ReactNode; choices: Choice[] }) => Promise<string | null>
}

/** Promise-based modal dialogs: `if (await dialogs.confirm({...})) ...` */
export function useDialogs(): [ReactNode, Dialogs] {
  const [spec, setSpec] = useState<Spec | null>(null)
  const [text, setText] = useState('')
  const resolver = useRef<(value: unknown) => void>(() => {})

  const open = useCallback(<T,>(s: Spec) => {
    setSpec(s)
    if (s.kind === 'prompt') setText(s.initial)
    return new Promise<T>((resolve) => {
      resolver.current = resolve as (value: unknown) => void
    })
  }, [])

  const close = (value: unknown) => {
    setSpec(null)
    resolver.current(value)
  }

  const dialogs: Dialogs = useMemo(
    () => ({
      confirm: (o) => open<boolean>({ kind: 'confirm', confirmLabel: 'Continue', ...o }),
      prompt: (o) => open<string | null>({ kind: 'prompt', initial: '', confirmLabel: 'Save', ...o }),
      choose: (o) => open<string | null>({ kind: 'choice', ...o }),
    }),
    [open],
  )

  const cancelValue = spec?.kind === 'confirm' ? false : null
  const element = spec && (
    <div className="dialog-backdrop" onMouseDown={() => close(cancelValue)}>
      <div className="dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal>
        <h2>{spec.title}</h2>
        {spec.message && <div className="dialog-message">{spec.message}</div>}

        {spec.kind === 'prompt' && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (text.trim().length >= 3) close(text.trim())
            }}
          >
            <textarea
              autoFocus
              rows={3}
              value={text}
              placeholder={spec.placeholder}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  if (text.trim().length >= 3) close(text.trim())
                }
                if (e.key === 'Escape') close(null)
              }}
            />
            <div className="dialog-buttons">
              {text.trim().length < 3 && <span className="hint">Type at least 3 characters</span>}
              <button type="button" className="btn" onClick={() => close(null)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={text.trim().length < 3}>
                {spec.confirmLabel}
              </button>
            </div>
          </form>
        )}

        {spec.kind === 'confirm' && (
          <div className="dialog-buttons">
            <button className="btn" onClick={() => close(false)}>Cancel</button>
            <button autoFocus className={`btn ${spec.danger ? 'btn-danger-solid' : 'btn-primary'}`} onClick={() => close(true)}>
              {spec.confirmLabel}
            </button>
          </div>
        )}

        {spec.kind === 'choice' && (
          <div className="dialog-choices">
            {spec.choices.map((c) => (
              <button key={c.value} className="choice" onClick={() => close(c.value)}>
                <strong>{c.label}</strong>
                {c.hint && <span>{c.hint}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )

  return [element, dialogs]
}
