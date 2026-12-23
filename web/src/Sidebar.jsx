// The list on the left: folders, with notes and boards as equals under them. A canvas with several
// pages opens like a folder; one with a single page is just that board.
import React, { useState } from 'react'
import { Icon } from './icons.jsx'
import { ago } from './tree.js'

const DRAG = 'application/x-vcanvas'
const dragged = (e) => { try { return JSON.parse(e.dataTransfer.getData(DRAG)) } catch { return null } }

function Row({ depth, icon, label, active, open, onToggle, onClick, tag, lock, onMenu, onAdd, addLabel, drag, drop }) {
  const [over, setOver] = useState(false)
  return (
    <div
      className={'row' + (active ? ' active' : '') + (over ? ' over' : '') + (onToggle ? ' opens' : '')}
      style={{ paddingLeft: 6 + depth * 14 }}
      draggable={!!drag}
      onDragStart={drag ? (e) => { e.dataTransfer.setData(DRAG, JSON.stringify(drag)); e.dataTransfer.effectAllowed = 'move' } : undefined}
      onDragOver={drop ? (e) => { if (e.dataTransfer.types.includes(DRAG)) { e.preventDefault(); e.stopPropagation(); setOver(true) } } : undefined}
      onDragLeave={drop ? () => setOver(false) : undefined}
      onDrop={drop ? (e) => { e.preventDefault(); e.stopPropagation(); setOver(false); const d = dragged(e); if (d) drop(d) } : undefined}
      onContextMenu={onMenu ? (e) => { e.preventDefault(); onMenu(e.currentTarget) } : undefined}
    >
      <button className="row-main" onClick={onClick || onToggle} aria-expanded={onToggle ? !!open : undefined} aria-current={active ? 'page' : undefined}>
        <span className="row-icon" onClick={onToggle && onClick ? (e) => { e.stopPropagation(); onToggle() } : undefined}>
          <Icon name={icon} />
          {onToggle && <span className={'turn' + (open ? ' open' : '')}><Icon name="forward" /></span>}
        </span>
        <span className="label" title={label}>{label}</span>
        {tag && <span className="tag">{tag}</span>}
        {lock && <span className="lock" title="Varys can’t read this"><Icon name="lock" size={14} /><span className="unseen">private</span></span>}
      </button>
      {onAdd && <button className="tool small" aria-label={addLabel} title={addLabel} onClick={(e) => onAdd(e.currentTarget)}><Icon name="plus" size={16} /></button>}
      {onMenu && <button className="tool small dots" aria-label={'More for ' + label} title="More" onClick={(e) => onMenu(e.currentTarget)}><Icon name="dots" size={16} /></button>}
    </div>
  )
}

export function Sidebar({ data, current, expanded, toggle, open, actions, saveState, onHide }) {
  const rows = (nodes, depth, inPrivate) => (nodes || []).map((n) => {
    const lock = n.private && !inPrivate
    if (n.type === 'folder') {
      const isOpen = expanded.has('f:' + n.path)
      return (
        <React.Fragment key={'f:' + n.path}>
          <Row depth={depth} icon={isOpen ? 'folder-open' : 'folder'} label={n.name} open={isOpen} onToggle={() => toggle('f:' + n.path)}
            active={current?.folder === n.path} lock={lock}
            onAdd={(el) => actions.newMenu(el, n.path)} addLabel={`New in ${n.name}`}
            onMenu={(el) => actions.menu(el, { kind: 'folder', path: n.path, title: n.name })}
            drag={{ kind: 'folder', path: n.path }}
            drop={(d) => d.kind !== 'page' && actions.move(d, n.path)} />
          {isOpen && rows(n.children, depth + 1, n.private)}
          {isOpen && !(n.children || []).length && <div className="row empty" style={{ paddingLeft: 6 + (depth + 1) * 14 + 30 }}>Empty</div>}
        </React.Fragment>
      )
    }
    if (n.type === 'note') {
      return <Row key={'n:' + n.path} depth={depth} icon="note" label={n.title} lock={lock} active={current?.note === n.path}
        onClick={() => open(n.path)}
        onMenu={(el) => actions.menu(el, { kind: 'note', path: n.path, title: n.title })}
        drag={{ kind: 'note', path: n.path }} />
    }
    const target = { kind: 'canvas', path: n.path, title: n.title }
    if (n.pages.length < 2) {
      return <Row key={'c:' + n.path} depth={depth} icon="board" label={n.title} lock={lock} active={current?.canvas === n.path}
        tag={n.pages[0]?.by === 'agent' ? 'agent' : null}
        onClick={() => open(n.path, n.pages[0]?.id)}
        onMenu={(el) => actions.menu(el, target)}
        drag={{ kind: 'canvas', path: n.path }}
        drop={(d) => d.kind === 'page' && actions.move(d, n.path)} />
    }
    const isOpen = expanded.has('c:' + n.path)
    return (
      <React.Fragment key={'c:' + n.path}>
        <Row depth={depth} icon="boards" label={n.title} lock={lock} open={isOpen} onToggle={() => toggle('c:' + n.path)}
          active={current?.canvas === n.path && !isOpen}
          onAdd={() => actions.newPage(n.path)} addLabel={`New page in ${n.title}`}
          onMenu={(el) => actions.menu(el, target)}
          drag={{ kind: 'canvas', path: n.path }}
          drop={(d) => d.kind === 'page' && actions.move(d, n.path)} />
        {isOpen && n.pages.map((p) => (
          <Row key={n.path + '/' + p.id} depth={depth + 1} icon="board" label={p.title}
            active={current?.canvas === n.path && current.page === p.id}
            tag={p.by === 'agent' ? 'agent' : null}
            onClick={() => open(n.path, p.id)}
            onMenu={(el) => actions.menu(el, { kind: 'page', path: n.path, page: p.id, title: p.title })}
            drag={{ kind: 'page', path: n.path, page: p.id }} />
        ))}
      </React.Fragment>
    )
  })

  const last = data?.lastCommit ? ago(data.lastCommit * 1000) : null
  return (
    <aside className="sidebar">
      <div className="side-head">
        <button className="tool" aria-label="Hide the sidebar" title="Hide the sidebar" onClick={onHide}><Icon name="sidebar" /></button>
        <button className="tool" aria-label="New folder" title="New folder" onClick={() => actions.newFolder()}><Icon name="folder-new" /></button>
      </div>
      <button className="brand" onClick={actions.home}>Varys Canvas</button>
      <nav className="tree" aria-label="Folders"
        onDragOver={(e) => { if (e.dataTransfer.types.includes(DRAG)) e.preventDefault() }}
        onDrop={(e) => { e.preventDefault(); const d = dragged(e); if (d && d.kind !== 'page') actions.move(d, '') }}>
        {rows(data?.tree, 0, false)}
      </nav>
      <div className="side-foot">{saveState} · {last ? (last === 'now' ? 'history kept just now' : `history kept ${last}${/min|h|days/.test(last) ? ' ago' : ''}`) : 'no history yet'}</div>
    </aside>
  )
}
