import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatAddress } from '../../src/webmail/compose.ts'
import { type Contact, complete, currentToken, suggest } from '../../src/webmail/contacts.ts'

/** An address field with suggestions for the address being typed (arrows, Enter or Tab to pick, Esc to close). */
export function AddressInput({
  name,
  label,
  value,
  contacts,
  onChange,
  inputRef,
}: {
  name: string
  label: string
  value: string
  contacts: readonly Contact[]
  onChange: (v: string) => void
  inputRef?: (el: HTMLInputElement | null) => void
}): JSX.Element {
  const [active, setActive] = useState(0)
  const [open, setOpen] = useState(false)
  const list = open ? suggest(contacts, currentToken(value).text) : []
  const pick = (c: Contact): void => {
    onChange(complete(value, formatAddress(c)))
    setOpen(false)
  }
  return (
    <div class="address-input">
      <input
        ref={inputRef}
        type="text"
        name={name}
        aria-label={label}
        autocomplete="off"
        role="combobox"
        aria-expanded={list.length > 0}
        aria-controls={`${name}-suggestions`}
        value={value}
        onInput={(e) => {
          onChange(e.currentTarget.value)
          setActive(0)
          setOpen(true)
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (list.length === 0) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length)
          } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault()
            pick(list[Math.min(active, list.length - 1)] as Contact)
          } else if (e.key === 'Escape') {
            e.stopPropagation()
            setOpen(false)
          }
        }}
      />
      {list.length ? (
        <div class="suggestions" id={`${name}-suggestions`} role="listbox">
          {list.map((c, i) => (
            <div
              key={c.email}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              class={i === active ? 'active' : ''}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(c)
              }}
            >
              {c.name ? <strong>{c.name}</strong> : null} <span class="muted">{c.email}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
