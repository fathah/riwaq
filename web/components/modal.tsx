'use client'

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './icons'

type ModalProps = {
  trigger: string
  triggerIcon?: IconName
  disabled?: boolean
  onOpen?: () => void
  dismissible?: boolean
  title: string
  description: string
  children: ReactNode
  tone?: 'primary' | 'secondary'
}

// Keep the native focus trap and backdrop alive until the exit finishes.
// A reversed transition, cancellation or reduced motion needs no fixed timer.
export async function closeModal(dialog: HTMLDialogElement | null) {
  if (!dialog?.open || dialog.classList.contains('is-closing')) return
  dialog.classList.replace('is-open', 'is-closing')
  await Promise.allSettled(dialog.getAnimations().map(animation => animation.finished))
  if (dialog.open) dialog.close()
}

export function Modal({ trigger, triggerIcon, title, description, children, tone = 'primary', disabled, onOpen, dismissible = true }: ModalProps) {
  const [open, setOpen] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropPress = useRef(false)
  const titleId = useId()
  const descriptionId = useId()

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!open || !dialog || dialog.open) return
    dialog.showModal()
    // Establish the initial dialog and backdrop styles before transitioning.
    dialog.getBoundingClientRect()
    dialog.classList.add('is-open')
    dialog.querySelector<HTMLElement>('input:not([type=hidden]):enabled, textarea:enabled, select:enabled')?.focus({ preventScroll: true })
  }, [open])

  return (
    <>
      <button
        type="button"
        className={triggerIcon ? 'icon-button' : `button button-${tone}`}
        aria-haspopup="dialog"
        aria-label={triggerIcon ? trigger : undefined}
        title={triggerIcon ? trigger : undefined}
        disabled={disabled}
        onClick={() => { onOpen?.(); setOpen(true) }}
      >
        {triggerIcon ? <Icon name={triggerIcon} /> : <>{trigger} {tone === 'primary' && <Icon name="plus" />}</>}
      </button>
      {open && createPortal(
        <dialog
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          className="modal t-modal"
          ref={dialogRef}
          onCancel={event => {
            event.preventDefault()
            if (dismissible) void closeModal(event.currentTarget)
          }}
          onClose={() => setOpen(false)}
          onPointerDown={event => { backdropPress.current = event.target === event.currentTarget }}
          onClick={event => {
            if (dismissible && backdropPress.current && event.target === event.currentTarget) void closeModal(event.currentTarget)
          }}
        >
          <section className="modal-card">
            <header className="modal-header">
              <div><h2 id={titleId}>{title}</h2><p id={descriptionId}>{description}</p></div>
              <button disabled={!dismissible} aria-label="Close dialog" className="icon-button" type="button" onClick={() => void closeModal(dialogRef.current)}><Icon name="close" /></button>
            </header>
            {children}
          </section>
        </dialog>,
        document.body,
      )}
    </>
  )
}
